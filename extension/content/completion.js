// gemini-advice completion predicate.
//
// Classic content script. It sets globalThis.GeminiAdviceCompletion and uses
// globalThis.GeminiAdviceSelectors only when that global exists.
//
// The core is pure: it creates no clocks, timers, schedulers or observers.
// Callers pass timestamps and turn snapshots in, and own the settle timer.
//
// Evaluation shape:
//   { complete, confidence, state, reasons, partial, fingerprint }
//
// Selector contract (selectors.js, optional):
//   - semantic selector strings or arrays anywhere in the object, for example
//       { answer: '.markdown-main-panel', thoughts: 'model-thoughts', media: ['img', 'video'] }
//   - a get(name) helper, or query(root, name) / queryAll(root, name)
//   - an optional fingerprint(host) helper
//   Aliases accepted for answer/thoughts/media are listed in SELECTOR_ALIASES.

(function (global) {
  'use strict';

  const VERSION = 1;
  // P5 live-calibrated defaults: the tracker requires positive DOM evidence
  // (footer complete, toolbar non-empty, no stop/thinking/error/stopped) plus a
  // quiet window over the turn fingerprint. Mutations reset the window. Hidden
  // tabs keep a conservative 3000 ms window because timers and observers are
  // wake-gated/throttled there.
  const DEFAULT_SETTLE_MS = 250;
  const DEFAULT_HIDDEN_SETTLE_MS = 3000;
  const MAX_FINGERPRINT_CHARS = 1000000;

  const DEFAULT_STOPPED_MARKERS = [
    'you stopped this response',
    'you stopped the response',
    'you stopped this message',
    'response stopped',
    'generation stopped',
    'stopped generating'
  ];

  const DEFAULT_ERROR_MARKERS = [
    'something went wrong',
    'an error occurred',
    'there was an error',
    'error generating response',
    'failed to generate',
    'could not generate',
    'unable to generate',
    'response failed',
    'request failed',
    'service unavailable',
    'try again later',
    'quota exceeded',
    'you have reached your limit',
    'rate limit'
  ];

  const BENIGN_ERROR_TOKENS = [
    '',
    '0',
    'false',
    'no',
    'none',
    'null',
    'ok',
    'no error',
    'no-error',
    'no_error'
  ];

  // Named helpers exposed by selectors.js, preferred over raw selector lists.
  const SELECTOR_GETTERS = {
    answer: ['getAssistantBody'],
    thoughts: ['getThoughtsContainers'],
    media: ['getGeneratedImage']
  };

  const SELECTOR_ALIASES = {
    answer: [
      'answer',
      'answerBody',
      'answerContent',
      'assistantBody',
      'responseBody',
      'responseContent',
      'markdown',
      'modelResponse',
      'assistantAnswer',
      'assistantResponse',
      'response',
      'content'
    ],
    thoughts: [
      'thoughts',
      'thought',
      'modelThoughts',
      'thoughtContainer',
      'thoughtsContainer',
      'thinking',
      'thinkingPanel',
      'reasoning'
    ],
    media: [
      'media',
      'generatedMedia',
      'images',
      'image',
      'attachments',
      'generatedImage',
      'mediaItems'
    ],
    draft: [
      'draft',
      'drafts',
      'responseDraft',
      'responseDrafts',
      'answerDraft',
      'modelResponseDraft'
    ],
    activeDraft: [
      'activeDraft',
      'selectedDraft',
      'draftActive',
      'currentDraft',
      'activeResponseDraft'
    ]
  };

  // Mirrors extract.js: a draft ladder is only meaningful together with the
  // marker that says which sibling draft is the visible/active one.
  const DEFAULT_DRAFT_SELECTORS = [
    'response-draft',
    '.response-draft',
    '.model-response-draft',
    '[data-test-id="draft"]',
    '.draft-response',
    '.response-container.draft'
  ];

  const DEFAULT_ACTIVE_DRAFT_SELECTORS = [
    '.selected',
    '.active',
    '[aria-selected="true"]',
    '[data-selected="true"]'
  ];

  // ---------- small pure helpers ----------

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function firstNumber(...values) {
    for (const value of values) {
      if (isFiniteNumber(value)) return value;
      if (typeof value === 'string' && value.trim() !== '' && isFinite(Number(value))) return Number(value);
    }
    return null;
  }

  function firstId(...values) {
    for (const value of values) {
      if (typeof value === 'string' && value !== '') return value;
      if (typeof value === 'number' && isFinite(value)) return String(value);
    }
    return null;
  }

  function firstValue(...values) {
    for (const value of values) {
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return null;
  }

  function toBool(value) {
    if (value === true || value === false) return value;
    if (value === null || value === undefined) return false;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      const text = value.trim().toLowerCase();
      return text !== '' && text !== '0' && text !== 'false' && text !== 'no' && text !== 'none' && text !== 'null';
    }
    return Boolean(value);
  }

  function normalizeText(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function addReason(reasons, code) {
    if (reasons.indexOf(code) === -1) reasons.push(code);
  }

  function mergeMarkers(defaults, extra) {
    if (extra === null || extra === undefined) return defaults;
    const list = Array.isArray(extra) ? extra : [extra];
    const merged = defaults.slice();
    for (const marker of list) {
      if (typeof marker === 'string' && marker !== '' && merged.indexOf(marker) === -1) merged.push(marker);
    }
    return merged;
  }

  function findMarker(value, markers) {
    const haystack = normalizeText(value);
    if (haystack === '') return null;
    for (const marker of markers) {
      const needle = normalizeText(marker);
      if (needle !== '' && haystack.indexOf(needle) !== -1) return marker;
    }
    return null;
  }

  function resolveErrorValue(value, markers) {
    if (value === null || value === undefined || value === false) return false;
    if (value === true) return true;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      const text = normalizeText(value);
      if (text === '') return false;
      if (BENIGN_ERROR_TOKENS.indexOf(text) !== -1) return false;
      if (findMarker(text, markers) !== null) return true;
      // Any other explicit error text from the caller is still an error signal.
      return true;
    }
    if (typeof value === 'object') {
      if (value.ok === true && (value.error === undefined || value.error === null)) return false;
      const nested = firstValue(value.message, value.text, value.reason, value.code, value.error);
      if (nested !== null && nested !== value) return resolveErrorValue(nested, markers);
      return true;
    }
    return Boolean(value);
  }

  function resolveStoppedValue(value, markers) {
    if (value === null || value === undefined || value === false) return false;
    if (value === true) return true;
    if (typeof value === 'object') {
      const nested = firstValue(value.text, value.textContent, value.message, value.marker);
      if (nested !== null && nested !== value) return resolveStoppedValue(nested, markers);
      return false;
    }
    return findMarker(value, markers) !== null;
  }

  // ---------- turn scoping ----------

  function normalizeBaseline(baseline) {
    if (baseline === null || baseline === undefined) return null;
    if (typeof baseline === 'number') {
      return { assistantCount: baseline, turnId: null, fingerprint: null };
    }
    if (typeof baseline !== 'object') return null;
    return {
      assistantCount: firstNumber(
        baseline.assistantCount,
        baseline.count,
        baseline.assistantTurns,
        baseline.turnCount,
        baseline.modelResponseCount,
        baseline.responses
      ),
      turnId: firstId(
        baseline.turnId,
        baseline.assistantTurnId,
        baseline.lastTurnId,
        baseline.lastAssistantTurnId,
        baseline.responseId,
        baseline.id
      ),
      fingerprint: firstId(baseline.fingerprint, baseline.answerFingerprint)
    };
  }

  function resolveTurn(input, baseline) {
    const currentCount = firstNumber(
      input.assistantCount,
      input.assistantTurns,
      input.turnCount,
      input.modelResponseCount,
      input.responses
    );
    const currentTurnId = firstId(
      input.turnId,
      input.assistantTurnId,
      input.responseId,
      input.currentTurnId,
      input.turn
    );
    const explicit =
      typeof input.newAssistantTurn === 'boolean' ? input.newAssistantTurn
        : typeof input.isNewTurn === 'boolean' ? input.isNewTurn
          : typeof input.turnIsNew === 'boolean' ? input.turnIsNew
            : null;
    const delta = firstNumber(input.newAssistantTurns, input.turnDelta, input.newTurns);
    const baselineCount = baseline ? baseline.assistantCount : null;
    const baselineTurnId = baseline ? baseline.turnId : null;
    const countNew = baselineCount !== null && currentCount !== null ? currentCount > baselineCount : null;
    const idNew = baselineTurnId !== null && currentTurnId !== null
      ? String(currentTurnId) !== String(baselineTurnId)
      : null;

    let isNew = null;
    let basis = 'unknown';

    // Baseline evidence is authoritative: an explicit "new turn" flag never
    // overrides a count or turn id that says this is still the prior turn.
    if (countNew === false || idNew === false) {
      isNew = false;
      basis = countNew === false ? 'count' : 'turn_id';
    } else if (explicit !== null) {
      isNew = explicit;
      basis = 'explicit';
    } else if (countNew !== null) {
      isNew = countNew;
      basis = 'count';
    } else if (idNew !== null) {
      isNew = idNew;
      basis = 'turn_id';
    } else if (delta !== null) {
      isNew = delta > 0;
      basis = 'delta';
    } else if (baseline === null) {
      // No baseline was supplied: the caller is responsible for passing a
      // turn-scoped host, so treat the turn as current but flag it.
      isNew = true;
      basis = 'assumed';
    }

    if (isNew === null) isNew = false;

    const footerTurnId = firstId(input.footerTurnId, input.footerTurn, input.footerForTurnId);
    const footerFromPriorTurn =
      input.footerFromPriorTurn === true ||
      input.footerFresh === false ||
      (footerTurnId !== null && baselineTurnId !== null && String(footerTurnId) === String(baselineTurnId)) ||
      (footerTurnId !== null && currentTurnId !== null && String(footerTurnId) !== String(currentTurnId));

    return {
      isNew,
      basis,
      currentTurnId,
      baselineTurnId,
      footerTurnId,
      footerFromPriorTurn
    };
  }

  // ---------- snapshot field resolution ----------

  function resolveStopVisible(input) {
    return (
      toBool(input.stopVisible) ||
      toBool(input.isStopVisible) ||
      toBool(input.stopButtonVisible) ||
      toBool(input.stopButton)
    );
  }

  function resolveBusy(input) {
    const thinking =
      toBool(input.thinking) ||
      toBool(input.thinkingVisible) ||
      toBool(input.thoughtsGrowing) ||
      toBool(input.thinkingAvatar);
    const progress =
      toBool(input.progress) ||
      toBool(input.progressVisible) ||
      toBool(input.progressbar) ||
      toBool(input.progressBar);
    const loading = toBool(input.loading) || toBool(input.spinner);
    return {
      thinking,
      progress,
      loading,
      busy: toBool(input.busy) || thinking || progress || loading
    };
  }

  function resolveAnswer(input) {
    if (typeof input.answerNonEmpty === 'boolean') return input.answerNonEmpty;
    if (typeof input.answerEmpty === 'boolean') return !input.answerEmpty;
    const text = firstValue(input.answerText, input.answerMarkdown, input.answerBodyText, input.responseText);
    if (typeof text === 'string') return text.trim() !== '';
    const length = firstNumber(input.answerLen, input.answerChars, input.answerLength, input.answerTextLen);
    if (length !== null) return length > 0;
    const mediaCount = firstNumber(input.mediaCount, input.generatedMediaCount);
    if (mediaCount !== null && mediaCount > 0) return true;
    if (Array.isArray(input.media) && input.media.length > 0) return true;
    if (typeof input.textLen === 'number') return input.textLen > 0;
    return false;
  }

  function classToken(value, token) {
    if (typeof value !== 'string') return false;
    return value.split(/\s+/).indexOf(token) !== -1;
  }

  function classListContains(node, token) {
    if (!node || typeof node !== 'object') return false;
    const classList = node.classList;
    if (classList && typeof classList.contains === 'function') {
      try {
        return classList.contains(token) === true;
      } catch (error) {
        return false;
      }
    }
    const className = node.className;
    if (typeof className === 'string') return classToken(className, token);
    if (Array.isArray(className)) return className.indexOf(token) !== -1;
    return false;
  }

  function isExplicitResponseFooterNode(node) {
    if (!node || typeof node !== 'object') return false;
    if (classListContains(node, 'response-footer')) return true;
    if (typeof node.tagName === 'string' && node.tagName.toLowerCase() === 'response-footer') return true;
    if (typeof node.getAttribute === 'function') {
      try {
        if (node.getAttribute('data-test-id') === 'response-footer') return true;
      } catch (error) {
        // Attribute reads are best effort.
      }
    }
    return false;
  }

  function resolveFooter(input) {
    let complete = false;
    let present = null;

    // Prefer an explicit `.response-footer` node over a fallback action/toolbar
    // node even if both fields are present: only the explicit footer carries
    // the authoritative `.complete` state. Fall back to the existing field
    // precedence when neither node is explicit.
    const footerCandidates = [input.footer, input.responseFooter, input.messageFooter];
    let footerNode = null;
    for (let index = 0; index < footerCandidates.length; index += 1) {
      if (isExplicitResponseFooterNode(footerCandidates[index])) {
        footerNode = footerCandidates[index];
        break;
      }
    }
    if (!footerNode) footerNode = firstValue(input.footer, input.responseFooter, input.messageFooter);
    if (footerNode && typeof footerNode === 'object') present = true;

    // footerComplete and footerIsComplete are aliases: a boolean flag, a
    // class string or a footer node is read the same way under either name.
    const footerFlag = input.footerComplete !== undefined && input.footerComplete !== null
      ? input.footerComplete
      : input.footerIsComplete;
    if (typeof footerFlag === 'boolean') {
      complete = footerFlag;
    } else if (typeof footerFlag === 'string') {
      complete = classToken(footerFlag, 'complete');
    } else if (footerNode && typeof footerNode === 'object') {
      complete = classListContains(footerNode, 'complete');
    }

    if (!complete && typeof input.footerClass === 'string') complete = classToken(input.footerClass, 'complete');
    if (!complete && Array.isArray(input.footerClasses)) complete = input.footerClasses.indexOf('complete') !== -1;

    if (typeof input.footerPresent === 'boolean') present = input.footerPresent;
    if (typeof input.footerExists === 'boolean') present = input.footerExists;

    // A footer that is still animating or generating is not complete even if
    // the complete class is already present (live Pro evidence).
    if (complete) {
      const animated =
        toBool(input.footerAnimated) ||
        toBool(input.footerGenerating) ||
        toBool(input.footerStreaming) ||
        (footerNode && typeof footerNode === 'object' && (
          classListContains(footerNode, 'animated') ||
          classListContains(footerNode, 'generating') ||
          classListContains(footerNode, 'streaming')
        ));
      if (animated) complete = false;
    }
    if (present === false) complete = false;

    return { complete, present };
  }

  function resolveToolbar(input) {
    if (typeof input.toolbarNonEmpty === 'boolean') return input.toolbarNonEmpty;
    if (typeof input.actionsNonEmpty === 'boolean') return input.actionsNonEmpty;
    if (typeof input.toolbarEmpty === 'boolean') return !input.toolbarEmpty;
    const count = firstNumber(input.toolbarCount, input.actionCount, input.actionsCount, input.toolbarItemsCount);
    if (count !== null) return count > 0;
    if (Array.isArray(input.toolbarItems)) return input.toolbarItems.length > 0;
    const toolbar = firstValue(input.toolbar, input.actionBar, input.messageActions);
    if (toolbar && typeof toolbar === 'object') {
      if (typeof toolbar.childElementCount === 'number') return toolbar.childElementCount > 0;
      if (typeof toolbar.querySelectorAll === 'function') {
        try {
          return toolbar.querySelectorAll('*').length > 0;
        } catch (error) {
          return false;
        }
      }
      if (Array.isArray(toolbar.children)) return toolbar.children.length > 0;
    }
    return false;
  }

  function resolveTextGrew(input) {
    if (typeof input.textGrew === 'boolean') return input.textGrew;
    const textLen = firstNumber(
      input.textLen,
      input.answerTextLen,
      input.answerLen,
      input.answerChars,
      typeof input.answerText === 'string' ? input.answerText.length : null,
      typeof input.answerMarkdown === 'string' ? input.answerMarkdown.length : null
    );
    const previous = firstNumber(input.previousTextLen, input.lastTextLen);
    if (textLen !== null && previous !== null) return textLen > previous;
    if (textLen !== null && previous === null) return textLen > 0;
    return false;
  }

  function resolveGenerationSeen(input, textGrew, stopVisible) {
    const sawStop = toBool(input.stopObserved) || toBool(input.sawStop) || stopVisible;
    const streamOpened = toBool(input.streamOpened) || toBool(input.networkStreamOpened) || toBool(input.streamSeen);
    return toBool(input.generationSeen) || sawStop || streamOpened || textGrew;
  }

  function resolveHidden(input, fallback) {
    if (typeof input.hidden === 'boolean') return input.hidden;
    if (typeof input.visible === 'boolean') return !input.visible;
    const state = input.visibilityState || input.visibility;
    if (state === 'hidden' || state === 'prerender') return true;
    if (state === 'visible') return false;
    if (typeof input.documentHidden === 'boolean') return input.documentHidden;
    return typeof fallback === 'boolean' ? fallback : false;
  }

  function resolveSettleWindow(input, hidden) {
    const explicit = firstNumber(input.settleWindow);
    if (explicit !== null) return explicit;
    if (hidden) {
      const hiddenMs = firstNumber(input.hiddenSettleWindow, input.hiddenSettleMs);
      return hiddenMs !== null ? hiddenMs : DEFAULT_HIDDEN_SETTLE_MS;
    }
    const foreground = firstNumber(input.settleMs);
    return foreground !== null ? foreground : DEFAULT_SETTLE_MS;
  }

  function resolveStability(input, windowMs) {
    const fingerprint = input.fingerprint === null || input.fingerprint === undefined ? null : String(input.fingerprint);
    const previous = input.previousFingerprint === null || input.previousFingerprint === undefined
      ? null
      : String(input.previousFingerprint);
    const now = firstNumber(input.now);
    const lastMutationAt = firstNumber(input.lastMutationAt, input.fingerprintChangedAt);
    const stableSince = firstNumber(input.fingerprintSince, input.stableSince, input.since);

    if (typeof input.settled === 'boolean') {
      return { settled: input.settled, known: true, stableForMs: firstNumber(input.stableForMs), windowMs };
    }
    if (typeof input.settleWindowElapsed === 'boolean') {
      return { settled: input.settleWindowElapsed, known: true, stableForMs: null, windowMs };
    }

    const stableFor = firstNumber(input.stableForMs, input.fingerprintStableMs, input.stableMs);
    if (stableFor !== null) {
      return { settled: stableFor >= windowMs, known: true, stableForMs: stableFor, windowMs };
    }

    if (fingerprint !== null && previous !== null && fingerprint === previous && now !== null) {
      const anchor = Math.max(
        stableSince !== null ? stableSince : -Infinity,
        lastMutationAt !== null ? lastMutationAt : -Infinity
      );
      if (isFinite(anchor)) {
        const elapsed = Math.max(0, now - anchor);
        return { settled: elapsed >= windowMs, known: true, stableForMs: elapsed, windowMs };
      }
    }

    if (fingerprint !== null && previous !== null && fingerprint !== previous) {
      return { settled: false, known: true, stableForMs: 0, windowMs };
    }

    if (typeof input.fingerprintStable === 'boolean') {
      return { settled: input.fingerprintStable, known: true, stableForMs: null, windowMs };
    }

    return { settled: false, known: false, stableForMs: null, windowMs };
  }

  // ---------- evaluation ----------

  function makeResult(complete, confidence, state, reasons, partial, fingerprint) {
    return {
      complete,
      confidence,
      state,
      reasons,
      partial,
      fingerprint: fingerprint === null || fingerprint === undefined ? null : String(fingerprint)
    };
  }

  /**
   * Evaluate one turn snapshot.
   *
   * Positive-evidence conjunction:
   *   1. new assistant turn relative to the baseline (never a prior footer)
   *   2. generation was seen (stop observed, text grew, or stream opened)
   *   3. stop control absent
   *   4. no thinking/progress/loading indicator
   *   5. answer body non-empty
   *   6. footer exists and carries the "complete" class
   *   7. toolbar/actions non-empty
   *   8. no latched error
   *   9. no stopped marker
   *  10. answer+thoughts+media fingerprint stable for the settle window
   *  11. tab visible or the network stream is final
   *
   * Stability inputs, in precedence order: settled, settleWindowElapsed,
   * stableForMs, then previousFingerprint + fingerprintSince/lastMutationAt + now.
   */
  function evaluateCompletion(input) {
    const source = input && typeof input === 'object' ? input : {};
    const reasons = [];

    const baseline = normalizeBaseline(source.baseline);
    const turn = resolveTurn(source, baseline);
    const hidden = resolveHidden(source, source.hiddenFallback);
    const stopVisible = resolveStopVisible(source);
    const busy = resolveBusy(source);
    const answerNonEmpty = resolveAnswer(source);
    const footer = resolveFooter(source);
    const footerComplete = footer.complete && !turn.footerFromPriorTurn;
    const toolbarNonEmpty = resolveToolbar(source);
    const errorMarkers = mergeMarkers(DEFAULT_ERROR_MARKERS, source.errorMarkers);
    const stoppedMarkers = mergeMarkers(DEFAULT_STOPPED_MARKERS, source.stoppedMarkers);
    const error =
      resolveErrorValue(source.error, errorMarkers) ||
      resolveErrorValue(source.hasError, errorMarkers) ||
      resolveErrorValue(source.errorLatched, errorMarkers) ||
      findMarker(source.errorText, errorMarkers) !== null;
    const stopped =
      toBool(source.stopped) ||
      toBool(source.hasStoppedMarker) ||
      resolveStoppedValue(source.stoppedMarker, stoppedMarkers) ||
      resolveStoppedValue(source.stopMarker, stoppedMarkers) ||
      findMarker(source.stoppedText, stoppedMarkers) !== null;
    const textGrew = resolveTextGrew(source);
    const generationSeen = resolveGenerationSeen(source, textGrew, stopVisible);
    const networkFinal =
      toBool(source.networkFinal) || toBool(source.streamFinal) || toBool(source.networkStreamFinal);
    const windowMs = resolveSettleWindow(source, hidden);
    const stability = resolveStability(source, windowMs);
    const fingerprint = source.fingerprint === null || source.fingerprint === undefined
      ? null
      : String(source.fingerprint);

    if (turn.isNew) {
      addReason(reasons, 'new_assistant_turn');
      if (turn.basis === 'assumed') addReason(reasons, 'turn_scope_assumed');
    } else {
      addReason(reasons, 'no_new_assistant_turn');
    }
    if (turn.footerFromPriorTurn) addReason(reasons, 'footer_from_prior_turn');
    addReason(reasons, generationSeen ? 'generation_seen' : 'generation_unseen');
    addReason(reasons, stopVisible ? 'stop_visible' : 'stop_absent');
    if (busy.thinking) addReason(reasons, 'thinking_visible');
    if (busy.progress) addReason(reasons, 'progress_visible');
    if (busy.loading) addReason(reasons, 'loading_visible');
    addReason(reasons, answerNonEmpty ? 'answer_present' : 'answer_empty');
    addReason(reasons, footerComplete ? 'footer_complete' : footer.present === false ? 'footer_missing' : 'footer_incomplete');
    addReason(reasons, toolbarNonEmpty ? 'toolbar_non_empty' : 'toolbar_empty');
    if (error) addReason(reasons, 'error_latched');
    if (stopped) addReason(reasons, 'stopped_marker');
    if (stability.settled) addReason(reasons, 'settled');
    else if (stability.known) addReason(reasons, 'settling');
    else addReason(reasons, 'fingerprint_unknown');
    if (hidden) {
      addReason(reasons, 'tab_hidden');
      if (networkFinal) addReason(reasons, 'network_final');
    } else {
      addReason(reasons, 'tab_visible');
    }

    // A stopped turn is never complete, even when its footer still says complete.
    if (stopped) return makeResult(false, 'none', 'stopped', reasons, true, fingerprint);
    if (error) return makeResult(false, 'none', 'error', reasons, answerNonEmpty, fingerprint);

    if (!turn.isNew) {
      const active = stopVisible || busy.busy;
      return makeResult(false, active ? 'low' : 'none', active ? 'thinking' : 'unknown', reasons, false, fingerprint);
    }

    if (busy.busy) {
      return makeResult(false, answerNonEmpty ? 'low' : 'none', 'thinking', reasons, answerNonEmpty, fingerprint);
    }

    if (stopVisible) {
      return makeResult(false, answerNonEmpty ? 'low' : 'none', 'streaming', reasons, answerNonEmpty, fingerprint);
    }

    if (!answerNonEmpty) {
      return makeResult(false, 'none', 'unknown', reasons, false, fingerprint);
    }

    if (!generationSeen) {
      return makeResult(false, 'low', 'unknown', reasons, true, fingerprint);
    }

    const visibleOrFinal = !hidden || networkFinal;
    if (footerComplete && toolbarNonEmpty && stability.settled && visibleOrFinal) {
      return makeResult(true, 'high', 'complete', reasons, false, fingerprint);
    }

    if (footerComplete && !stability.settled) {
      return makeResult(false, 'medium', 'settling', reasons, true, fingerprint);
    }
    if (footerComplete && stability.settled && !toolbarNonEmpty) {
      return makeResult(false, 'low', 'partial', reasons, true, fingerprint);
    }
    if (footerComplete && stability.settled && !visibleOrFinal) {
      return makeResult(false, 'medium', 'settling', reasons, true, fingerprint);
    }
    if (footerComplete && toolbarNonEmpty) {
      return makeResult(false, 'medium', 'settling', reasons, true, fingerprint);
    }
    if (!stability.settled) {
      return makeResult(false, 'low', 'settling', reasons, true, fingerprint);
    }
    return makeResult(false, 'low', 'partial', reasons, true, fingerprint);
  }

  // ---------- turn tracker ----------

  class TurnTracker {
    constructor(options) {
      const opts = options && typeof options === 'object' ? options : {};
      this.baseline = normalizeBaseline(opts.baseline);
      this.hidden = typeof opts.hidden === 'boolean' ? opts.hidden : false;
      this.settleWindow = firstNumber(opts.settleWindow);
      this.settleMs = firstNumber(opts.settleMs);
      this.hiddenSettleMs = firstNumber(opts.hiddenSettleMs, opts.hiddenSettleWindow);
      this.stoppedMarkers = mergeMarkers(DEFAULT_STOPPED_MARKERS, opts.stoppedMarkers);
      this.errorMarkers = mergeMarkers(DEFAULT_ERROR_MARKERS, opts.errorMarkers);
      this.lastNow = firstNumber(opts.now);
      if (this.lastNow === null) this.lastNow = 0;
      this.lastEvaluation = null;
      this.lastSnapshot = null;
      this.observeCount = 0;
      this.resetEvidence();
    }

    resetEvidence() {
      this.sawStop = false;
      this.streamOpened = false;
      this.textGrew = false;
      this.maxTextLen = 0;
      this.errorLatched = false;
      this.stoppedLatched = false;
      this.lastFingerprint = null;
      this.fingerprintSince = null;
      this.lastMutationAt = null;
    }

    reset(options) {
      const opts = options && typeof options === 'object' ? options : {};
      if ('baseline' in opts) this.baseline = normalizeBaseline(opts.baseline);
      if (typeof opts.hidden === 'boolean') this.hidden = opts.hidden;
      const now = firstNumber(opts.now);
      if (now !== null) this.lastNow = now;
      const settleWindow = firstNumber(opts.settleWindow);
      if (settleWindow !== null) this.settleWindow = settleWindow;
      const settle = firstNumber(opts.settleMs);
      if (settle !== null) this.settleMs = settle;
      const hiddenSettle = firstNumber(opts.hiddenSettleMs, opts.hiddenSettleWindow);
      if (hiddenSettle !== null) this.hiddenSettleMs = hiddenSettle;
      this.resetEvidence();
      this.lastEvaluation = null;
      this.lastSnapshot = null;
      this.observeCount = 0;
      return this;
    }

    /**
     * observe(now, snapshot) or observe(snapshot).
     *
     * Snapshot fields: stopVisible, textLen, footerComplete, toolbarNonEmpty,
     * stoppedMarker, thinking, error, visibilityState, networkFinal, fingerprint,
     * plus any other evaluateCompletion input (turn ids/counts, lastMutationAt,
     * settled, ...).
     */
    observe(nowOrSnapshot, maybeSnapshot) {
      let now;
      let snapshot;

      if (nowOrSnapshot && typeof nowOrSnapshot === 'object') {
        snapshot = nowOrSnapshot;
        now = firstNumber(snapshot.now);
      } else {
        now = firstNumber(nowOrSnapshot);
        snapshot = maybeSnapshot && typeof maybeSnapshot === 'object' ? maybeSnapshot : {};
      }
      if (now === null) now = firstNumber(snapshot.now);
      if (now === null) now = this.lastNow;
      if (now < this.lastNow) now = this.lastNow;
      this.lastNow = now;
      this.observeCount += 1;

      if (typeof snapshot.hidden === 'boolean') this.hidden = snapshot.hidden;
      else this.hidden = resolveHidden(snapshot, this.hidden);

      const stopVisible = resolveStopVisible(snapshot);
      if (stopVisible) this.sawStop = true;
      if (toBool(snapshot.streamOpened) || toBool(snapshot.networkStreamOpened) || toBool(snapshot.streamSeen)) {
        this.streamOpened = true;
      }

      const textLen = firstNumber(
        snapshot.textLen,
        snapshot.answerTextLen,
        snapshot.answerLen,
        snapshot.answerChars,
        typeof snapshot.answerText === 'string' ? snapshot.answerText.length : null,
        typeof snapshot.answerMarkdown === 'string' ? snapshot.answerMarkdown.length : null
      );
      const previousTextLen = this.maxTextLen;
      if (textLen !== null && textLen > this.maxTextLen) {
        this.maxTextLen = textLen;
        this.textGrew = true;
      }

      const errorNow =
        resolveErrorValue(snapshot.error, this.errorMarkers) ||
        resolveErrorValue(snapshot.hasError, this.errorMarkers) ||
        resolveErrorValue(snapshot.errorLatched, this.errorMarkers) ||
        findMarker(snapshot.errorText, this.errorMarkers) !== null;
      if (errorNow) this.errorLatched = true;

      const stoppedNow =
        toBool(snapshot.stopped) ||
        toBool(snapshot.hasStoppedMarker) ||
        resolveStoppedValue(snapshot.stoppedMarker, this.stoppedMarkers) ||
        resolveStoppedValue(snapshot.stopMarker, this.stoppedMarkers) ||
        findMarker(snapshot.stoppedText, this.stoppedMarkers) !== null;
      if (stoppedNow) this.stoppedLatched = true;

      let fingerprint = snapshot.fingerprint;
      const previousFingerprint = this.lastFingerprint;
      if (fingerprint !== undefined && fingerprint !== null) {
        fingerprint = String(fingerprint);
        if (this.lastFingerprint === null) {
          this.lastFingerprint = fingerprint;
          this.fingerprintSince = now;
        } else if (fingerprint !== this.lastFingerprint) {
          this.lastFingerprint = fingerprint;
          this.fingerprintSince = now;
          this.lastMutationAt = now;
        }
      } else {
        fingerprint = null;
      }

      const mutationAt = firstNumber(snapshot.lastMutationAt, snapshot.fingerprintChangedAt);
      if (mutationAt !== null) {
        this.lastMutationAt = this.lastMutationAt === null ? mutationAt : Math.max(this.lastMutationAt, mutationAt);
      }

      const evaluation = evaluateCompletion({
        baseline: this.baseline,
        now,
        hidden: this.hidden,
        visibilityState: snapshot.visibilityState,
        networkFinal: snapshot.networkFinal,
        streamFinal: snapshot.streamFinal,
        networkStreamFinal: snapshot.networkStreamFinal,
        stopVisible,
        stopObserved: this.sawStop,
        sawStop: this.sawStop,
        streamOpened: this.streamOpened,
        generationSeen: snapshot.generationSeen,
        textLen,
        previousTextLen,
        textGrew: this.textGrew || toBool(snapshot.textGrew),
        footerComplete: snapshot.footerComplete,
        footerIsComplete: snapshot.footerIsComplete,
        footer: snapshot.footer,
        responseFooter: snapshot.responseFooter,
        messageFooter: snapshot.messageFooter,
        footerClass: snapshot.footerClass,
        footerClasses: snapshot.footerClasses,
        footerPresent: snapshot.footerPresent,
        footerExists: snapshot.footerExists,
        footerTurnId: snapshot.footerTurnId,
        footerTurn: snapshot.footerTurn,
        footerForTurnId: snapshot.footerForTurnId,
        footerFromPriorTurn: snapshot.footerFromPriorTurn,
        footerFresh: snapshot.footerFresh,
        toolbarNonEmpty: snapshot.toolbarNonEmpty,
        toolbarEmpty: snapshot.toolbarEmpty,
        toolbarCount: snapshot.toolbarCount,
        toolbarItems: snapshot.toolbarItems,
        toolbarItemsCount: snapshot.toolbarItemsCount,
        actionCount: snapshot.actionCount,
        toolbar: snapshot.toolbar,
        actionBar: snapshot.actionBar,
        messageActions: snapshot.messageActions,
        thinking: snapshot.thinking,
        thinkingVisible: snapshot.thinkingVisible,
        thoughtsGrowing: snapshot.thoughtsGrowing,
        thinkingAvatar: snapshot.thinkingAvatar,
        progress: snapshot.progress,
        progressVisible: snapshot.progressVisible,
        progressbar: snapshot.progressbar,
        progressBar: snapshot.progressBar,
        loading: snapshot.loading,
        spinner: snapshot.spinner,
        busy: snapshot.busy,
        answerEmpty: snapshot.answerEmpty,
        answerText: snapshot.answerText,
        answerMarkdown: snapshot.answerMarkdown,
        answerBodyText: snapshot.answerBodyText,
        responseText: snapshot.responseText,
        answerLen: snapshot.answerLen,
        answerChars: snapshot.answerChars,
        answerLength: snapshot.answerLength,
        answerTextLen: snapshot.answerTextLen,
        mediaCount: snapshot.mediaCount,
        generatedMediaCount: snapshot.generatedMediaCount,
        media: snapshot.media,
        assistantCount: snapshot.assistantCount,
        assistantTurns: snapshot.assistantTurns,
        turnCount: snapshot.turnCount,
        modelResponseCount: snapshot.modelResponseCount,
        responses: snapshot.responses,
        turnId: snapshot.turnId,
        assistantTurnId: snapshot.assistantTurnId,
        responseId: snapshot.responseId,
        currentTurnId: snapshot.currentTurnId,
        turn: snapshot.turn,
        newAssistantTurn: snapshot.newAssistantTurn,
        isNewTurn: snapshot.isNewTurn,
        turnIsNew: snapshot.turnIsNew,
        newAssistantTurns: snapshot.newAssistantTurns,
        turnDelta: snapshot.turnDelta,
        newTurns: snapshot.newTurns,
        error: this.errorLatched,
        errorLatched: this.errorLatched,
        errorText: snapshot.errorText,
        errorMarkers: this.errorMarkers,
        stopped: snapshot.stopped,
        stoppedMarker: this.stoppedLatched ? true : snapshot.stoppedMarker,
        stoppedText: snapshot.stoppedText,
        stoppedMarkers: this.stoppedMarkers,
        fingerprint,
        previousFingerprint: snapshot.previousFingerprint !== undefined
          ? snapshot.previousFingerprint
          : previousFingerprint,
        fingerprintSince: this.fingerprintSince,
        lastMutationAt: this.lastMutationAt,
        fingerprintChangedAt: snapshot.fingerprintChangedAt,
        settled: snapshot.settled,
        settleWindowElapsed: snapshot.settleWindowElapsed,
        stableForMs: snapshot.stableForMs,
        fingerprintStableMs: snapshot.fingerprintStableMs,
        stableMs: snapshot.stableMs,
        fingerprintStable: snapshot.fingerprintStable,
        settleWindow: snapshot.settleWindow !== undefined ? snapshot.settleWindow : this.settleWindow,
        settleMs: firstNumber(snapshot.settleMs) !== null ? snapshot.settleMs : this.settleMs,
        hiddenSettleWindow: snapshot.hiddenSettleWindow,
        hiddenSettleMs: firstNumber(snapshot.hiddenSettleMs) !== null ? snapshot.hiddenSettleMs : this.hiddenSettleMs
      });

      this.lastSnapshot = snapshot;
      this.lastEvaluation = evaluation;
      return evaluation;
    }
  }

  function createTurnTracker(options) {
    return new TurnTracker(options);
  }

  // ---------- selector-backed fingerprint ----------

  function normalizeKey(key) {
    return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function normalizeSelectorValue(value, depth) {
    const level = depth || 0;
    if (level > 3 || value === null || value === undefined) return [];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed === '' ? [] : [trimmed];
    }
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) {
        for (const selector of normalizeSelectorValue(item, level + 1)) {
          if (out.indexOf(selector) === -1) out.push(selector);
        }
      }
      return out;
    }
    if (typeof value === 'object') {
      const out = [];
      const fields = ['selectors', 'ladder', 'all', 'primary', 'fallback', 'fallbacks', 'value'];
      for (const field of fields) {
        if (value[field] !== undefined) {
          for (const selector of normalizeSelectorValue(value[field], level + 1)) {
            if (out.indexOf(selector) === -1) out.push(selector);
          }
        }
      }
      return out;
    }
    return [];
  }

  const selectorListCache = new WeakMap();

  function findSelectorList(name) {
    const selectorsGlobal = global.GeminiAdviceSelectors;
    if (!selectorsGlobal || typeof selectorsGlobal !== 'object') return [];
    let cached = selectorListCache.get(selectorsGlobal);
    if (cached && Object.prototype.hasOwnProperty.call(cached, name)) return cached[name];
    const result = findSelectorListUncached(selectorsGlobal, name);
    if (!cached) {
      cached = Object.create(null);
      selectorListCache.set(selectorsGlobal, cached);
    }
    cached[name] = result;
    return result;
  }

  function findSelectorListUncached(selectorsGlobal, name) {
    const aliases = SELECTOR_ALIASES[name] || [name];
    const wanted = {};
    for (const alias of aliases) wanted[normalizeKey(alias)] = true;

    if (typeof selectorsGlobal.get === 'function') {
      for (const alias of aliases) {
        try {
          const found = normalizeSelectorValue(selectorsGlobal.get(alias));
          if (found.length) return found;
        } catch (error) {
          // Selector helpers are best-effort; fall through to the object walk.
        }
      }
    }

    const queue = [{ value: selectorsGlobal, depth: 0 }];
    const seen = [];
    while (queue.length) {
      const item = queue.shift();
      const value = item.value;
      if (value === null || value === undefined || item.depth > 3) continue;
      if (typeof value !== 'object') continue;
      if (seen.indexOf(value) !== -1) continue;
      seen.push(value);

      for (const key of Object.keys(value)) {
        const child = value[key];
        if (wanted[normalizeKey(key)]) {
          const found = normalizeSelectorValue(child);
          if (found.length) return found;
        }
        if (child && typeof child === 'object' && item.depth < 3) {
          queue.push({ value: child, depth: item.depth + 1 });
        }
      }
    }
    return [];
  }

  function querySelectorList(root, list) {
    const out = [];
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    for (const selector of list) {
      try {
        const nodes = root.querySelectorAll(selector);
        for (let index = 0; index < nodes.length; index += 1) out.push(nodes[index]);
      } catch (error) {
        // Ignore a selector the current frontend does not understand.
      }
    }
    return out;
  }

  function normalizeNodeResult(result, root) {
    if (result === null || result === undefined) return [];
    if (typeof result === 'string') return querySelectorList(root, [result]);
    if (Array.isArray(result)) {
      const out = [];
      for (const item of result) {
        for (const node of normalizeNodeResult(item, root)) {
          if (out.indexOf(node) === -1) out.push(node);
        }
      }
      return out;
    }
    if (typeof result === 'object') {
      if (typeof result.length === 'number' && typeof result.item === 'function') {
        const out = [];
        for (let index = 0; index < result.length; index += 1) {
          const node = result.item(index);
          if (node) out.push(node);
        }
        return out;
      }
      if (typeof result.nodeType === 'number') return [result];
      if (result.node !== undefined) return normalizeNodeResult(result.node, root);
      if (result.nodes !== undefined) return normalizeNodeResult(result.nodes, root);
      if (result.elements !== undefined) return normalizeNodeResult(result.elements, root);
    }
    return [];
  }

  function selectNodes(root, name) {
    const selectorsGlobal = global.GeminiAdviceSelectors;
    if (!selectorsGlobal || !root) return [];

    // 1. A dedicated helper such as getAssistantBody(host).
    const getters = SELECTOR_GETTERS[name] || [];
    for (const getter of getters) {
      const fn = selectorsGlobal[getter];
      if (typeof fn !== 'function') continue;
      try {
        const nodes = normalizeNodeResult(fn.call(selectorsGlobal, root), root);
        if (nodes.length) return nodes;
      } catch (error) {
        // Fall through to the selector list.
      }
    }

    // 2. Semantic selector list, queried through the public helpers when present.
    const list = findSelectorList(name);
    if (!list.length) return [];

    for (const fnName of ['queryAll', 'query', 'selectAll', 'select', 'findAll', 'find']) {
      const fn = selectorsGlobal[fnName];
      if (typeof fn !== 'function') continue;
      try {
        const nodes = normalizeNodeResult(fn.call(selectorsGlobal, root, list), root);
        if (nodes.length) return nodes;
      } catch (error) {
        // Try the next helper shape.
      }
    }

    return querySelectorList(root, list);
  }

  function uniqueNodes(nodes) {
    const out = [];
    for (const node of nodes) {
      if (out.indexOf(node) === -1) out.push(node);
    }
    return out;
  }

  function textOf(node) {
    if (node && typeof node.textContent === 'string') return node.textContent;
    return '';
  }

  function collectText(nodes) {
    let text = '';
    for (const node of nodes) {
      if (text.length >= MAX_FINGERPRINT_CHARS) break;
      text += textOf(node);
    }
    return text.length > MAX_FINGERPRINT_CHARS ? text.slice(0, MAX_FINGERPRINT_CHARS) : text;
  }

  function mediaDescriptor(node) {
    if (!node || typeof node !== 'object') return '';
    const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : 'node';
    let source = '';
    try {
      source =
        node.currentSrc ||
        node.src ||
        (typeof node.getAttribute === 'function' && (node.getAttribute('src') || node.getAttribute('data-src') || node.getAttribute('poster'))) ||
        '';
    } catch (error) {
      source = '';
    }
    let alt = '';
    try {
      alt = node.alt || (typeof node.getAttribute === 'function' && node.getAttribute('alt')) || '';
    } catch (error) {
      alt = '';
    }
    const width = firstNumber(node.naturalWidth, node.width);
    const height = firstNumber(node.naturalHeight, node.height);
    return [tag, source, alt, width === null ? '' : width, height === null ? '' : height].join('|');
  }

  function fnv1a(text, seed) {
    let hash = seed >>> 0;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  function padHash(value) {
    return ('00000000' + value.toString(16)).slice(-8);
  }

  // ---------- active draft resolution ----------
  //
  // Mirrors extract.js: sibling drafts exist, but only the visible/active one
  // is the answer. selectors.js exports no draft helper today, so the ladders
  // come from the shared catalogue when it grows one and from the same
  // fallbacks extract.js uses otherwise.

  function resolveSelectorList(name, fallback) {
    const out = [];
    for (const selector of findSelectorList(name).concat(fallback)) {
      if (out.indexOf(selector) === -1) out.push(selector);
    }
    return out;
  }

  function parentElementOf(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.parentElement) return node.parentElement;
    const parent = node.parentNode;
    return parent && parent.nodeType === 1 ? parent : null;
  }

  function selectorMatches(node, selector) {
    if (!node || typeof node !== 'object' || typeof selector !== 'string' || selector === '') return false;
    if (typeof node.matches === 'function') {
      try {
        if (node.matches(selector)) return true;
      } catch (error) {
        // A fake or older element may not understand the selector.
      }
    }
    // Simple class/attribute/tag fallbacks keep the resolver usable with the
    // minimal node fakes used by unit tests.
    const simple = selector.trim();
    const classMatch = /^\.([A-Za-z0-9_-]+)$/.exec(simple);
    if (classMatch) return classListContains(node, classMatch[1]);
    const attrMatch = /^\[([A-Za-z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]\s]*)))?\]$/.exec(simple);
    if (attrMatch && typeof node.getAttribute === 'function') {
      let value = null;
      try {
        value = node.getAttribute(attrMatch[1]);
      } catch (error) {
        value = null;
      }
      if (value === null || value === undefined) return false;
      const wanted = attrMatch[2] !== undefined ? attrMatch[2] : attrMatch[3] !== undefined ? attrMatch[3] : attrMatch[4];
      return wanted === undefined ? true : String(value) === wanted;
    }
    const tagMatch = /^[A-Za-z][A-Za-z0-9-]*$/.exec(simple);
    if (tagMatch && typeof node.tagName === 'string') return node.tagName.toLowerCase() === simple.toLowerCase();
    return false;
  }

  function matchesAnySelector(node, selectors) {
    for (const selector of selectors) {
      if (selectorMatches(node, selector)) return true;
    }
    return false;
  }

  function closestAnySelector(node, selectors, stopAt) {
    let current = node;
    while (current && current !== stopAt) {
      if (matchesAnySelector(current, selectors)) return current;
      current = parentElementOf(current);
    }
    return null;
  }

  function elementLooksHidden(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.hidden === true) return true;
    if (typeof node.getAttribute === 'function') {
      try {
        if (node.getAttribute('hidden') !== null || node.getAttribute('inert') !== null) return true;
        if (node.getAttribute('aria-hidden') === 'true') return true;
        const style = node.getAttribute('style') || '';
        if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(style)) return true;
      } catch (error) {
        // Attribute reads are best effort.
      }
    }
    if (
      classListContains(node, 'hidden') ||
      classListContains(node, 'is-hidden') ||
      classListContains(node, 'd-none')
    ) {
      return true;
    }
    try {
      const doc = node.ownerDocument;
      const view = doc && doc.defaultView;
      if (view && typeof view.getComputedStyle === 'function') {
        const style = view.getComputedStyle(node);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
      }
    } catch (error) {
      // Detached or fake DOM: attributes are the only evidence.
    }
    return false;
  }

  function isHiddenWithin(node, stopAt) {
    let current = node;
    while (current && current !== stopAt) {
      if (elementLooksHidden(current)) return true;
      current = parentElementOf(current);
    }
    return false;
  }

  function isInsideThoughts(node, host) {
    const thoughts = findSelectorList('thoughts');
    if (!thoughts.length) return false;
    return closestAnySelector(node, thoughts, host) !== null;
  }

  function hasDraftContent(node) {
    if (textOf(node).trim() !== '') return true;
    return querySelectorList(node, ['p', 'pre', 'ul', 'ol', 'table', '.katex', 'img', 'video', 'audio', 'canvas', 'iframe']).length > 0;
  }

  function pickActiveDraft(candidates, activeSelectors, host) {
    const list = uniqueNodes(candidates);
    if (!list.length) return null;
    const visible = list.filter((node) => !isHiddenWithin(node, host));
    const pool = visible.length ? visible : list;
    const explicit = pool.filter(
      (node) => matchesAnySelector(node, activeSelectors) || closestAnySelector(node, activeSelectors, host)
    );
    if (explicit.length) return explicit[explicit.length - 1];
    const withContent = pool.filter((node) => hasDraftContent(node));
    const finalPool = withContent.length ? withContent : pool;
    return finalPool[finalPool.length - 1] || null;
  }

  function deriveDraftContainers(nodes) {
    if (nodes.length < 2) return [];
    let common = parentElementOf(nodes[0]);
    while (common && !nodes.every((node) => typeof common.contains === 'function' && common.contains(node))) {
      common = parentElementOf(common);
    }
    if (!common) return [];
    const containers = [];
    for (const node of nodes) {
      let current = node;
      while (current && parentElementOf(current) !== common) current = parentElementOf(current);
      if (current && containers.indexOf(current) === -1) containers.push(current);
    }
    return containers.length > 1 ? containers : [];
  }

  // The answer body actually on screen: the active visible draft when the
  // turn has sibling drafts, otherwise every visible answer body. root is the
  // chosen draft container, or null when ordinary answer bodies were used.
  function resolveAnswerNodes(host) {
    const draftSelectors = resolveSelectorList('draft', DEFAULT_DRAFT_SELECTORS);
    const activeSelectors = resolveSelectorList('activeDraft', DEFAULT_ACTIVE_DRAFT_SELECTORS);

    const drafts = uniqueNodes(querySelectorList(host, draftSelectors)).filter(
      (node) =>
        node !== host &&
        !isHiddenWithin(node, host) &&
        !isInsideThoughts(node, host) &&
        hasDraftContent(node)
    );
    if (drafts.length) {
      const active = pickActiveDraft(drafts, activeSelectors, host);
      if (active) return { nodes: [active], root: active };
    }

    let bodies = uniqueNodes(selectNodes(host, 'answer')).filter((node) => !isInsideThoughts(node, host));
    const visibleBodies = bodies.filter((node) => !isHiddenWithin(node, host));
    if (visibleBodies.length) bodies = visibleBodies;

    if (bodies.length > 1) {
      // Multiple bodies are only drafts when the DOM says so (a draft
      // selector or an explicit active marker); otherwise they are ordinary
      // multi-part answer panels and every part is fingerprinted.
      const containers = deriveDraftContainers(bodies);
      if (containers.length > 1) {
        const looksLikeDrafts = containers.some(
          (node) => matchesAnySelector(node, draftSelectors) || closestAnySelector(node, draftSelectors, host)
        );
        const hasActiveMarker = containers.some(
          (node) => matchesAnySelector(node, activeSelectors) || closestAnySelector(node, activeSelectors, host)
        );
        if (looksLikeDrafts || hasActiveMarker) {
          const active = pickActiveDraft(containers, activeSelectors, host);
          if (active) return { nodes: [active], root: active };
        }
      }
    }

    return { nodes: bodies, root: null };
  }

  /**
   * Fingerprint the visible answer, thoughts and media of one assistant turn.
   * Returns null when no selectors are available or nothing resolves.
   */
  function fingerprintTurn(host) {
    const selectorsGlobal = global.GeminiAdviceSelectors;
    if (!selectorsGlobal || typeof selectorsGlobal !== 'object') return null;
    if (!host || typeof host.querySelectorAll !== 'function') return null;

    for (const fnName of ['fingerprint', 'fingerprintTurn', 'turnFingerprint']) {
      const fn = selectorsGlobal[fnName];
      if (typeof fn === 'function') {
        try {
          const value = fn.call(selectorsGlobal, host);
          if (typeof value === 'string' && value !== '') return value;
        } catch (error) {
          // Fall through to selector-based fingerprinting.
        }
      }
    }

    const resolved = resolveAnswerNodes(host);
    const answerNodes = resolved.nodes;
    const thoughtNodes = uniqueNodes(selectNodes(host, 'thoughts'));
    // Media is scoped to the active draft when one was chosen so an inactive
    // sibling draft cannot churn the fingerprint.
    const mediaNodes = uniqueNodes(selectNodes(resolved.root || host, 'media'));

    if (!answerNodes.length && !thoughtNodes.length && !mediaNodes.length) return null;

    const answerText = collectText(answerNodes);
    const thoughtsText = collectText(thoughtNodes);
    const mediaText = mediaNodes.map(mediaDescriptor).join('\n');
    const payload = answerText + '\u0000' + thoughtsText + '\u0000' + mediaText;

    return [
      'ga1',
      answerText.length,
      thoughtsText.length,
      mediaNodes.length,
      padHash(fnv1a(payload, 2166136261)),
      padHash(fnv1a(payload, 2246822519))
    ].join(':');
  }

  // ---------- public global ----------

  global.GeminiAdviceCompletion = {
    VERSION,
    DEFAULT_SETTLE_MS,
    DEFAULT_HIDDEN_SETTLE_MS,
    DEFAULT_STOPPED_MARKERS,
    DEFAULT_ERROR_MARKERS,
    evaluateCompletion,
    createTurnTracker,
    fingerprintTurn,
    TurnTracker
  };
})(globalThis);
