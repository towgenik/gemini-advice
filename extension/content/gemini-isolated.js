/*
 * gemini-isolated.js - ISOLATED-world turn driver for the gemini-advice extension.
 *
 * Classic content script (no imports, no exports). It is loaded after
 * selectors.js, editor.js, completion.js, extract.js and attachments.js and
 * attaches `globalThis.GeminiAdviceIsolated` so unit tests can load it in a vm.
 * Every sibling global is optional: a missing module becomes a typed error,
 * never a thrown exception at load time.
 *
 * ===========================================================================
 * Background <-> content contract (the background agent matches this)
 * ===========================================================================
 *
 * BACKGROUND -> CONTENT via runtime.onMessage:
 *
 *   {type: "GA_RUN", jobId, method, params}
 *     method: "gemini.ask" | "gemini.reply" | "gemini.task"
 *     Immediate reply:
 *       {ok: true, accepted: true}
 *       {ok: false, error: {code, message, retryable, activeJobId?}}
 *     One job per tab: a second GA_RUN while a job is active is rejected with
 *     code "busy". The accepted job reports progress and its terminal event
 *     through GA_EVENT (below), never through the reply.
 *
 *   {type: "GA_CANCEL", jobId}
 *     Reply: {ok: true, cancelled: true|false}
 *     Cancel is monotonic: the stop control is clicked once (a page click may
 *     not interrupt an untrusted generation), the job is marked cancelled and
 *     every late result is ignored. The terminal GA_EVENT for a cancelled job
 *     is an error event with code "cancelled" - never a result event.
 *
 *   {type: "GA_PING"}
 *     Reply: {ok: true, health: {
 *       url, surface, editorKind, temporaryChat, stopVisible,
 *       baseline: {userTurns, assistantTurns, conversationId},
 *       activeJobId?, activeState?
 *     }}
 *
 * CONTENT -> BACKGROUND via runtime.sendMessage:
 *
 *   {type: "GA_EVENT", jobId, seq, event}
 *     seq strictly increases from 1 per job. Background dedupes by
 *     (jobId, seq). Events for a job the background has not finished
 *     registering yet must be tolerated (the GA_RUN reply is sent first).
 *
 *     event = {kind: "state", state, stage?, elapsedMs}
 *             State/progress only. NEVER contains answer text.
 *             state: preparing | submitting | submitted | accepted |
 *                    thinking | streaming | settling | extracting |
 *                    parked | complete | partial | requires_action |
 *                    cancelled
 *             stage: short machine label (validate, surface, attachments,
 *                    insert, send, accept, observe, extract, task, cancel)
 *
 *           | {kind: "result", result: {
 *               state: "complete" | "partial" | "requires_action",
 *               answer, answer_format: "markdown", answer_chars,
 *               citations: [{title, url, domain}],
 *               media: [{kind, url, alt?, width?, height?, mime?}],
 *               conversation_id, conversation_url,
 *               flags: [string], timing: {elapsed_ms, accepted_ms?},
 *               partial: boolean, truncated: boolean
 *             }}
 *             Terminal. `media` entries are metadata/URLs only (the service
 *             worker materializes files); nothing here is a DOM node.
 *
 *           | {kind: "error", code, message, retryable?, detail?}
 *             Terminal. `detail` carries machine metadata only - counts,
 *             stages, reason codes - never raw page text, prompts or answers.
 *
 * Exactly one terminal event (result or error) is emitted per job.
 *
 * Error codes are the protocol.js base list (bad_request, busy, login_required,
 * captcha_required, conversation_not_found, editor_not_found, input_rejected,
 * task_unsupported, ambiguous_submit, gemini_error, timeout, cancelled,
 * internal_error, attachment_unsupported) plus three content-local codes the
 * background must accept: temporary_chat_requires_new_chat, mode_unavailable,
 * attachment_rejected.
 *
 * ===========================================================================
 * Request params
 * ===========================================================================
 *
 *   prompt           string  required (aliases: message, text, content)
 *   conversation_id  string  gemini.reply: the current URL must contain it
 *   surface          "chat" | "task" | "auto" (default auto)
 *   mode             string  mode picker label, e.g. "Neon", "Deeper analysis/High"
 *   context          string  extra caller context appended to the prompt
 *   tools            [string] tool menu labels (Search Google, Deep research,
 *                             Canvas, Create image/video/music, Guided learning)
 *   files            [{name, mime, dataBase64}]  attachments
 *   attachments      same shape as files
 *   inlineText       boolean: inline text/* attachments into the prompt instead
 *   deadlineAt       epoch ms absolute hard deadline
 *   deadlineMs       relative hard deadline in ms (deadlineAt wins)
 *   maxAnswerBytes   cap for the extracted markdown
 *   allowOverwrite  never honored; a non-empty draft is refused
 *
 * `wait_s` and `detach` are background concerns and are ignored here.
 *
 * ===========================================================================
 * MAIN world <-> ISOLATED world (window.postMessage, targetOrigin = origin)
 * ===========================================================================
 *
 * Envelope: {channel: "gemini-advice", nonce, type, requestId?, ...}
 * Every message is ignored unless event.source === window,
 * event.origin === location.origin, data.channel === "gemini-advice" and
 * data.nonce === the current job nonce. MAIN messages also carry
 * source: "main"; the driver does not require it.
 *
 * ISOLATED -> MAIN:
 *   INIT          {nonce, v}                      once per job, before any request
 *   ATTACH_FILES  {requestId, files}
 *   INSERT_PROMPT {requestId, text}               optional; the current MAIN
 *                                                observer does not answer it
 *
 * MAIN -> ISOLATED:
 *   INIT_ACK      {protocol, parser, selectors, attachments}   liveness
 *   PONG          {requestId?}
 *   ATTACH_RESULT {requestId?, ok, count, error?}
 *   INSERT_RESULT {requestId, ok, method?, readback?, error?}  if implemented
 *   STREAM_START  {transport, host, path, method, status?}     advisory only
 *   STREAM_SNAPSHOT {transport, textLength, thoughtsLength, frames,
 *                  errors, bytes, complete, terminalMarker?,
 *                  conversationId?, preview?}                  advisory only
 *   STREAM_END    {transport, bytes, frames, errors, textLength,
 *                  thoughtsLength, complete, capped, reason}    advisory only
 *
 * MAIN stream/metadata events are advisory: they can prove generation was
 * seen, but they never authorize completion, never mark a turn complete and
 * never trigger an action.
 *
 * ===========================================================================
 * Completion and limits
 * ===========================================================================
 *
 * Completion authority is the DOM conjunction from completion.js: new
 * turn-scoped assistant host, generation seen, stop absent, no thinking or
 * progress, non-empty answer (or media), footer `.complete` without
 * `animated`, non-empty toolbar, no latched error, no stopped marker, stable
 * fingerprint for the settle window (1200 ms visible / 3000 ms hidden).
 * A stopped marker ends the turn as partial; an error ends it as an error or
 * a partial result when text already exists; the hard deadline ends it as a
 * partial result when text exists, otherwise a "timeout" error.
 *
 * Budgets: chat hard 180000 ms, task hard 1800000 ms, settle 10000 ms,
 * streaming stall 120000 ms, send acceptance 15000 ms. params.deadlineAt /
 * deadlineMs can only shorten the hard budget. There is no polling:
 * MutationObserver plus one-shot timeouts, no rAF and no setInterval.
 *
 * ===========================================================================
 * Test surface (globalThis.GeminiAdviceIsolated)
 * ===========================================================================
 *
 *   VERSION, CHANNEL, METHODS, TIMEOUTS, ERROR_CODES
 *   createDriver(env?) -> driver
 *   install(env?) -> {installed, driver, dispose}
 *   getAutoDriver() -> driver of the auto-installed controller or null
 *   requestedSurface(method, params, taskActive?)
 *   classifyMethod(method), conversationIdFromUrl(url)
 *   normalizeBase64Records(files, attachments)
 *   makeStateEvent(state, stage, elapsedMs), makeErrorEvent(code, message, opts)
 *   makeResultEvent(result)
 *   readHealth(driver)  // what GA_PING returns, without messaging
 *
 * `env` is for tests: document, window, location, runtime, selectors, editor,
 * completion, extract, attachments, now, setTimeout, clearTimeout,
 * mutationObserverCtor. Missing entries fall back to the real globals.
 */

(function (global) {
  'use strict';

  const VERSION = 1;
  const CHANNEL = 'gemini-advice';
  const METHODS = Object.freeze(['gemini.ask', 'gemini.reply', 'gemini.task']);

  const MAX_PROMPT_CHARS = 1000000;
  const MAX_JOB_ID_CHARS = 200;
  const MAX_MODE_CHARS = 200;
  const MAX_INLINE_CHARS = 200000;
  const MAX_ATTACHMENTS = 10;
  const MAX_CITATIONS = 10;
  const MAX_TOOLS = 8;
  const MAX_TOOL_LABEL_CHARS = 64;
  // Grace given to a Deep Research plan card to auto-start before it is
  // surfaced as requires_action. The live proof saw the card auto-start
  // without a click, so a card that is still there after this window needs a
  // human (or an explicit approve tool that does not exist yet).
  const PLAN_GRACE_MS = 5000;

  const TIMEOUTS = Object.freeze({
    surfaceMs: 5000,
    modeMs: 5000,
    editorMs: 30000,
    attachmentMs: 30000,
    mainWorldMs: 30000,
    sendControlMs: 15000,
    sendAcceptMs: 15000,
    stopClearMs: 15000,
    chipVerifyMs: 10000,
    settleBudgetMs: 10000,
    settleWindowMs: 1200,
    hiddenSettleWindowMs: 3000,
    streamStallMs: 120000,
    chatHardMs: 180000,
    taskHardMs: 1800000
  });

  // Mutation batches arrive far faster than a snapshot can be built while the
  // answer streams. One-shot coalescing keeps the watch event-driven (the timer
  // is only scheduled by a mutation and never repeats) while making the
  // per-batch snapshot cost independent of the token rate.
  const MUTATION_DEBOUNCE_MS = 60;

  const ERROR_CODES = Object.freeze([
    'bad_request',
    'busy',
    'login_required',
    'captcha_required',
    'conversation_not_found',
    'editor_not_found',
    'input_rejected',
    'task_unsupported',
    'temporary_chat_requires_new_chat',
    'mode_unavailable',
    'tool_unavailable',
    'attachment_unsupported',
    'attachment_rejected',
    'ambiguous_submit',
    'gemini_error',
    'timeout',
    'cancelled',
    'internal_error'
  ]);

  const UPSELL_WORDS = /\b(upgrade|upsell|subscribe|subscription|premium|pro plan|ultra|get more|learn more|try pro|try ultra|buy|purchase)\b/i;

  // ---------------------------------------------------------------------------
  // Generic helpers
  // ---------------------------------------------------------------------------

  function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  function isFunction(value) {
    return typeof value === 'function';
  }

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function asString(value) {
    return typeof value === 'string' ? value : '';
  }

  function firstString() {
    for (let index = 0; index < arguments.length; index += 1) {
      const value = arguments[index];
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return '';
  }

  function uniquePush(list, value) {
    if (!Array.isArray(list) || typeof value !== 'string' || !value) return list;
    if (list.indexOf(value) === -1) list.push(value);
    return list;
  }

  function collapseWhitespace(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function sumTextLength(nodes) {
    if (!Array.isArray(nodes)) return 0;
    let total = 0;
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index];
      if (node && typeof node.textContent === 'string') total += node.textContent.length;
    }
    return total;
  }

  function elementText(el, maxChars) {
    if (!el || typeof el.textContent !== 'string') return '';
    const text = collapseWhitespace(el.textContent);
    return typeof maxChars === 'number' && maxChars > 0 && text.length > maxChars ? text.slice(0, maxChars) : text;
  }

  function getAttribute(el, name) {
    if (!el || !isFunction(el.getAttribute)) return null;
    try {
      return el.getAttribute(name);
    } catch (_) {
      return null;
    }
  }

  function isDisabledControl(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (getAttribute(el, 'aria-disabled') === 'true') return true;
    return false;
  }

  function isConnected(el) {
    if (!el) return false;
    return el.isConnected !== false;
  }

  function clickElement(el) {
    if (!el || !isFunction(el.click)) return false;
    try {
      el.click();
      return true;
    } catch (_) {
      return false;
    }
  }

  function nextNonce() {
    const cryptoObject = global.crypto;
    if (cryptoObject && isFunction(cryptoObject.getRandomValues) && typeof Uint8Array === 'function') {
      try {
        const bytes = new Uint8Array(16);
        cryptoObject.getRandomValues(bytes);
        let hex = '';
        for (let index = 0; index < bytes.length; index += 1) {
          hex += (bytes[index] < 16 ? '0' : '') + bytes[index].toString(16);
        }
        return hex;
      } catch (_) {
        // Fall through to the weak fallback.
      }
    }
    let weak = '';
    for (let index = 0; index < 4; index += 1) {
      weak += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
    }
    return weak;
  }

  function conversationIdFromUrl(url) {
    const value = typeof url === 'string' ? url : url && typeof url.href === 'string' ? url.href : '';
    if (!value) return null;
    const match = /\/app\/([A-Za-z0-9_-]+)/.exec(value);
    return match ? match[1] : null;
  }

  function classifyMethod(method) {
    if (method === 'gemini.ask') return 'ask';
    if (method === 'gemini.reply') return 'reply';
    if (method === 'gemini.task') return 'task';
    return null;
  }

  function normalizeSurface(value) {
    const text = collapseWhitespace(value).toLowerCase();
    if (!text) return 'auto';
    if (text === 'task' || text === 'tasks') return 'task';
    if (text === 'chat' || text === 'chats') return 'chat';
    return 'auto';
  }

  function requestedSurface(method, params, taskActive) {
    if (method === 'gemini.task') return 'task';
    const raw = params && typeof params === 'object' ? normalizeSurface(params.surface) : 'auto';
    if (raw === 'task') return 'task';
    if (raw === 'chat') return 'chat';
    return taskActive === true ? 'task' : 'chat';
  }

  function normalizeBase64Records(files, attachments) {
    const records = [];
    const append = function (value, label) {
      if (value === undefined || value === null) return null;
      if (!Array.isArray(value)) return label + ' must be an array';
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (!isObject(item)) return label + ' entries must be objects';
        if (typeof item.name !== 'string' || !item.name) return label + ' entries need a name';
        if (typeof item.dataBase64 !== 'string') return label + ' entries need dataBase64';
        if (item.mime !== undefined && item.mime !== null && typeof item.mime !== 'string') {
          return label + ' mime must be a string';
        }
        records.push({
          name: item.name,
          mime: typeof item.mime === 'string' && item.mime ? item.mime : 'application/octet-stream',
          dataBase64: item.dataBase64
        });
      }
      return null;
    };
    const error = append(files, 'files') || append(attachments, 'attachments');
    if (error) return {ok: false, message: error};
    if (records.length > MAX_ATTACHMENTS) return {ok: false, message: 'too many attachments (max ' + MAX_ATTACHMENTS + ')'};
    return {ok: true, records: records};
  }

  function defaultRetryable(code) {
    if (code === 'timeout') return true;
    if (code === 'gemini_error') return true;
    if (code === 'busy') return true;
    if (code === 'editor_not_found') return true;
    return false;
  }

  function makeStateEvent(state, stage, elapsedMs) {
    const event = {kind: 'state', state: asString(state) || 'unknown'};
    if (typeof stage === 'string' && stage) event.stage = stage;
    if (isFiniteNumber(elapsedMs)) event.elapsedMs = Math.max(0, Math.round(elapsedMs));
    return event;
  }

  function makeErrorEvent(code, message, options) {
    const opts = isObject(options) ? options : {};
    const normalizedCode = asString(code) || 'internal_error';
    const event = {kind: 'error', code: normalizedCode, message: asString(message)};
    event.retryable = typeof opts.retryable === 'boolean' ? opts.retryable : defaultRetryable(normalizedCode);
    if (opts.detail !== undefined && opts.detail !== null) event.detail = opts.detail;
    return event;
  }

  function makeResultEvent(result) {
    return {kind: 'result', result: isObject(result) ? result : {}};
  }

  // ---------------------------------------------------------------------------
  // Environment
  // ---------------------------------------------------------------------------

  function getRuntimeFromGlobal() {
    const browserObject = global.browser;
    if (browserObject && browserObject.runtime) return browserObject.runtime;
    const chromeObject = global.chrome;
    if (chromeObject && chromeObject.runtime) return chromeObject.runtime;
    return null;
  }

  function createEnv(overrides) {
    const source = isObject(overrides) ? overrides : {};
    const env = {};
    for (const key of Object.keys(source)) env[key] = source[key];
    if (env.document === undefined) env.document = global.document || null;
    if (env.window === undefined) env.window = global.window || null;
    if (env.location === undefined) env.location = global.location || null;
    if (env.runtime === undefined) env.runtime = getRuntimeFromGlobal();
    if (env.selectors === undefined) env.selectors = global.GeminiAdviceSelectors || null;
    if (env.editor === undefined) env.editor = global.GeminiAdviceEditor || null;
    if (env.completion === undefined) env.completion = global.GeminiAdviceCompletion || null;
    if (env.extract === undefined) env.extract = global.GeminiAdviceExtract || null;
    if (env.attachments === undefined) env.attachments = global.GeminiAdviceAttachments || null;
    if (env.now === undefined) env.now = function () { return Date.now(); };
    if (env.setTimeout === undefined) {
      env.setTimeout = typeof global.setTimeout === 'function' ? global.setTimeout.bind(global) : null;
    }
    if (env.clearTimeout === undefined) {
      env.clearTimeout = typeof global.clearTimeout === 'function' ? global.clearTimeout.bind(global) : null;
    }
    if (env.mutationObserverCtor === undefined) {
      env.mutationObserverCtor = typeof global.MutationObserver === 'function' ? global.MutationObserver : null;
    }
    return env;
  }

  function getDocument(env) {
    if (env && env.document) return env.document;
    return global.document || null;
  }

  function getWindow(env) {
    if (env && env.window) return env.window;
    return global.window || null;
  }

  function getLocation(env) {
    if (env && env.location) return env.location;
    const doc = getDocument(env);
    if (doc && doc.location) return doc.location;
    return global.location || null;
  }

  function getRuntime(env) {
    if (env && env.runtime) return env.runtime;
    return getRuntimeFromGlobal();
  }

  function getSelectors(env) {
    if (env && env.selectors) return env.selectors;
    return global.GeminiAdviceSelectors || null;
  }

  function getEditorApi(env) {
    if (env && env.editor) return env.editor;
    return global.GeminiAdviceEditor || null;
  }

  function getCompletionApi(env) {
    if (env && env.completion) return env.completion;
    return global.GeminiAdviceCompletion || null;
  }

  function getExtractApi(env) {
    if (env && env.extract) return env.extract;
    return global.GeminiAdviceExtract || null;
  }

  function getAttachmentsApi(env) {
    if (env && env.attachments) return env.attachments;
    return global.GeminiAdviceAttachments || null;
  }

  function nowOf(env) {
    if (env && isFunction(env.now)) {
      try {
        const value = env.now();
        if (isFiniteNumber(value)) return value;
      } catch (_) {
        // Fall through to Date.now.
      }
    }
    return Date.now();
  }

  function getTimer(env, name) {
    if (env && isFunction(env[name])) return env[name];
    if (isFunction(global[name])) return global[name].bind(global);
    return null;
  }

  function clearTimer(env, id) {
    if (id === null || id === undefined) return;
    const clear = getTimer(env, 'clearTimeout');
    if (!clear) return;
    try {
      clear(id);
    } catch (_) {
      // A timer from another realm may not clear here; harmless.
    }
  }

  function getMutationObserver(env) {
    if (env && isFunction(env.mutationObserverCtor)) return env.mutationObserverCtor;
    if (isFunction(global.MutationObserver)) return global.MutationObserver;
    const doc = getDocument(env);
    const view = doc && doc.defaultView;
    if (view && isFunction(view.MutationObserver)) return view.MutationObserver;
    return null;
  }

  // ---------------------------------------------------------------------------
  // Cancellation signal (no AbortController dependency)
  // ---------------------------------------------------------------------------

  function createSignal() {
    let aborted = false;
    const listeners = new Set();
    return {
      get aborted() {
        return aborted;
      },
      addEventListener(type, listener) {
        if (type === 'abort' && isFunction(listener)) listeners.add(listener);
      },
      removeEventListener(type, listener) {
        if (type === 'abort') listeners.delete(listener);
      },
      abort() {
        if (aborted) return;
        aborted = true;
        const snapshot = Array.from(listeners);
        listeners.clear();
        for (let index = 0; index < snapshot.length; index += 1) {
          try {
            snapshot[index]();
          } catch (_) {
            // A listener must never break cancellation.
          }
        }
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Runtime messaging
  // ---------------------------------------------------------------------------

  function isPromiseStyleRuntime(env) {
    const browserObject = global.browser;
    const runtime = getRuntime(env);
    return !!(browserObject && browserObject.runtime && runtime && browserObject.runtime === runtime);
  }

  function sendRuntimeMessage(env, payload) {
    const runtime = getRuntime(env);
    if (!runtime || !isFunction(runtime.sendMessage)) return false;
    if (isPromiseStyleRuntime(env)) {
      // Firefox browser.* style: no callback argument, swallow the rejection
      // when the background is gone.
      try {
        const maybePromise = runtime.sendMessage(payload);
        if (maybePromise && isFunction(maybePromise.catch)) maybePromise.catch(function () {});
        return true;
      } catch (_) {
        return false;
      }
    }
    try {
      const maybePromise = runtime.sendMessage(payload, function () {
        // Read lastError so Chrome does not log an unchecked error. The
        // background may already be gone; events are fire-and-forget.
        void runtime.lastError;
      });
      if (maybePromise && isFunction(maybePromise.catch)) maybePromise.catch(function () {});
      return true;
    } catch (_) {
      try {
        const maybePromise = runtime.sendMessage(payload);
        if (maybePromise && isFunction(maybePromise.catch)) maybePromise.catch(function () {});
        return true;
      } catch (_) {
        return false;
      }
    }
  }

  function emitEvent(job, event) {
    if (!job || job.finished || !event) return false;
    job.seq += 1;
    return sendRuntimeMessage(job.env, {type: 'GA_EVENT', jobId: job.jobId, seq: job.seq, event: event});
  }

  function emitState(job, state, stage) {
    if (!job || job.finished) return false;
    const normalizedStage = typeof stage === 'string' && stage ? stage : null;
    if (job.lastState === state && job.lastStage === normalizedStage) return false;
    job.lastState = state;
    job.lastStage = normalizedStage;
    job.state = state;
    if (normalizedStage) job.stage = normalizedStage;
    return emitEvent(job, makeStateEvent(state, normalizedStage, nowOf(job.env) - job.startedAt));
  }

  // ---------------------------------------------------------------------------
  // One-shot waits: MutationObserver + timeout + abort, never polling
  // ---------------------------------------------------------------------------

  function waitFor(job, predicate, options) {
    const opts = isObject(options) ? options : {};
    const env = job.env;
    const doc = getDocument(env);
    const timeoutMs = isFiniteNumber(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 5000;
    const target = opts.target || (doc ? doc.documentElement || doc : null);
    const signal = opts.signal || job.signal;

    return new Promise(function (resolve) {
      if (signal && signal.aborted) {
        resolve({ok: false, reason: 'aborted'});
        return;
      }
      let done = false;
      let observer = null;
      let timer = null;

      const entry = {settle: settle};

      function cleanup() {
        if (observer) {
          try {
            observer.disconnect();
          } catch (_) {
            // Already disconnected.
          }
          observer = null;
        }
        if (timer !== null) {
          clearTimer(env, timer);
          timer = null;
        }
        if (signal && isFunction(signal.removeEventListener)) signal.removeEventListener('abort', onAbort);
        job.waiters.delete(entry);
      }

      function settle(value) {
        if (done) return;
        done = true;
        cleanup();
        resolve(value);
      }

      function onAbort() {
        settle({ok: false, reason: 'aborted'});
      }

      function check() {
        if (done) return true;
        let value = false;
        try {
          value = predicate();
        } catch (_) {
          value = false;
        }
        if (value) {
          settle({ok: true, value: value});
          return true;
        }
        return false;
      }

      job.waiters.add(entry);
      if (check()) return;

      const Observer = getMutationObserver(env);
      if (Observer && target && typeof target.nodeType === 'number') {
        try {
          observer = new Observer(function () {
            check();
          });
          observer.observe(
            target,
            opts.observe || {childList: true, subtree: true, attributes: true, characterData: true}
          );
        } catch (_) {
          observer = null;
        }
      }

      if (signal && isFunction(signal.addEventListener)) signal.addEventListener('abort', onAbort);

      const timerFn = getTimer(env, 'setTimeout');
      if (timerFn) {
        timer = timerFn(function () {
          settle({ok: false, reason: 'timeout'});
        }, timeoutMs);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Job model
  // ---------------------------------------------------------------------------

  function createJob(message, env, driver) {
    const params = isObject(message.params) ? message.params : {};
    const files = normalizeBase64Records(params.files, params.attachments);
    return {
      jobId: message.jobId,
      method: message.method,
      params: params,
      env: env,
      driver: driver,
      startedAt: nowOf(env),
      seq: 0,
      state: 'queued',
      stage: null,
      lastState: null,
      lastStage: null,
      finished: false,
      cancelled: false,
      cleaned: false,
      signal: createSignal(),
      waiters: new Set(),
      mainPending: new Map(),
      mainRequestSeq: 0,
      mainListenerInstalled: false,
      mainInitSent: false,
      mainAdvisory: {streamOpened: false, complete: false, events: 0, lastType: null, transport: null, ready: false},
      nonce: nextNonce(),
      files: files.ok ? files.records.slice() : [],
      baseline: null,
      surface: 'chat',
      editorInfo: null,
      tracker: null,
      settlingSince: null,
      lastFingerprint: null,
      lastThoughtsLen: 0,
      lastMutationAt: null,
      acceptedAt: null,
      taskRunningSeen: false,
      planSeenAt: null,
      planBaselinePresent: false,
      errorBaseline: [],
      flags: [],
      docListeners: [],
      requestEvaluate: null
    };
  }

  function validateRunMessage(message) {
    if (!isObject(message)) return invalid('message must be an object');
    if (typeof message.jobId !== 'string' || !message.jobId || message.jobId.length > MAX_JOB_ID_CHARS) {
      return invalid('jobId must be a non-empty string');
    }
    if (METHODS.indexOf(message.method) === -1) return invalid('unknown method');
    const params = message.params === undefined ? {} : message.params;
    if (!isObject(params)) return invalid('params must be an object');
    const prompt = firstString(params.prompt, params.message, params.text, params.content);
    if (!prompt.trim()) return invalid('prompt is required');
    if (prompt.length > MAX_PROMPT_CHARS) return invalid('prompt is too large');
    if (params.surface !== undefined && params.surface !== null) {
      if (['chat', 'task', 'auto'].indexOf(String(params.surface)) === -1) return invalid('unknown surface');
    }
    if (params.mode !== undefined && params.mode !== null) {
      if (typeof params.mode !== 'string' || params.mode.length > MAX_MODE_CHARS) return invalid('mode must be a short string');
    }
    if (params.context !== undefined && params.context !== null && typeof params.context !== 'string') {
      return invalid('context must be a string');
    }
    if (params.tools !== undefined && params.tools !== null) {
      if (!Array.isArray(params.tools)) return invalid('tools must be an array');
      if (params.tools.length > MAX_TOOLS) return invalid('too many tools (max ' + MAX_TOOLS + ')');
      for (let index = 0; index < params.tools.length; index += 1) {
        const tool = params.tools[index];
        if (typeof tool !== 'string' || !tool || tool.length > MAX_TOOL_LABEL_CHARS) {
          return invalid('tools entries must be short strings');
        }
      }
    }
    if (params.deadlineAt !== undefined && params.deadlineAt !== null && !isFiniteNumber(params.deadlineAt)) {
      return invalid('deadlineAt must be epoch milliseconds');
    }
    if (params.deadlineMs !== undefined && params.deadlineMs !== null && !isFiniteNumber(params.deadlineMs)) {
      return invalid('deadlineMs must be milliseconds');
    }
    if (
      params.maxAnswerBytes !== undefined &&
      params.maxAnswerBytes !== null &&
      !(isFiniteNumber(params.maxAnswerBytes) && params.maxAnswerBytes > 0)
    ) {
      return invalid('maxAnswerBytes must be a positive number');
    }
    const files = normalizeBase64Records(params.files, params.attachments);
    if (!files.ok) return invalid(files.message);
    return {ok: true};
  }

  function invalid(message) {
    return {ok: false, error: {code: 'bad_request', message: message, retryable: false}};
  }

  function remainingHardMs(job) {
    const hard = job.surface === 'task' ? TIMEOUTS.taskHardMs : TIMEOUTS.chatHardMs;
    let deadline = job.startedAt + hard;
    const params = job.params || {};
    let requested = null;
    if (isFiniteNumber(params.deadlineAt)) requested = params.deadlineAt;
    else if (isFiniteNumber(params.deadlineMs)) requested = job.startedAt + params.deadlineMs;
    if (requested !== null) deadline = Math.min(deadline, requested);
    return Math.max(0, deadline - nowOf(job.env));
  }

  // ---------------------------------------------------------------------------
  // MAIN-world window channel
  // ---------------------------------------------------------------------------

  function postWindow(job, payload) {
    const win = getWindow(job.env);
    if (!win || !isFunction(win.postMessage)) return false;
    const location = getLocation(job.env);
    const origin = location && typeof location.origin === 'string' && location.origin ? location.origin : '*';
    try {
      win.postMessage(payload, origin);
      return true;
    } catch (_) {
      try {
        win.postMessage(payload, '*');
        return true;
      } catch (_) {
        return false;
      }
    }
  }

  function ensureMainHandshake(job, options) {
    const opts = isObject(options) ? options : {};
    const win = getWindow(job.env);
    if (!win || !isFunction(win.addEventListener)) return false;
    if (!job.mainListenerInstalled) {
      addDocListener(job, win, 'message', function (event) {
        onWindowMessage(job, event);
      });
      job.mainListenerInstalled = true;
    }
    if (!job.mainInitSent || opts.reinit === true) {
      postWindow(job, {channel: CHANNEL, type: 'INIT', nonce: job.nonce, v: VERSION});
      job.mainInitSent = true;
    }
    return true;
  }

  function onWindowMessage(job, event) {
    if (!job || job.finished || !event) return;
    const win = getWindow(job.env);
    if (!win || event.source !== win) return;
    const location = getLocation(job.env);
    const origin = location && typeof location.origin === 'string' ? location.origin : '';
    if (origin && event.origin !== origin) return;
    const data = event.data;
    if (!isObject(data) || data.channel !== CHANNEL) return;

    const type0 = typeof data.type === 'string' ? data.type : '';
    if (type0 === 'MAIN_READY') {
      // MAIN just installed its listener. Re-send INIT: document_start ordering
      // between the two worlds is not fixed, and a lost INIT would silently
      // disable the advisory stream.
      ensureMainHandshake(job, {reinit: true});
      return;
    }
    if (data.nonce !== job.nonce) return;

    if (typeof data.requestId === 'string' && job.mainPending.has(data.requestId)) {
      const pending = job.mainPending.get(data.requestId);
      if (!pending.type || pending.type === data.type || data.type === 'ERROR') {
        job.mainPending.delete(data.requestId);
        if (pending.timer !== null) clearTimer(job.env, pending.timer);
        pending.resolve({ok: true, data: data});
        return;
      }
    }

    const type = typeof data.type === 'string' ? data.type : '';
    if (type === 'INIT_ACK') {
      job.mainAdvisory.ready = true;
      return;
    }
    if (/^STREAM/i.test(type) || type === 'METADATA' || type === 'ADVISORY') {
      job.mainAdvisory.events += 1;
      job.mainAdvisory.lastType = type;
      if (typeof data.transport === 'string') job.mainAdvisory.transport = data.transport;
      if (data.streamOpened === true || data.opened === true || /^STREAM/i.test(type)) {
        job.mainAdvisory.streamOpened = true;
      }
      if (data.complete === true || data.final === true) {
        job.mainAdvisory.complete = true;
      }
    }
  }

  function postMainRequest(job, type, payload, expectedResultType, timeoutMs) {
    return new Promise(function (resolve) {
      if (!ensureMainHandshake(job)) {
        resolve({ok: false, reason: 'unavailable'});
        return;
      }
      if (job.signal.aborted || job.finished) {
        resolve({ok: false, reason: 'aborted'});
        return;
      }
      job.mainRequestSeq += 1;
      const requestId = 'r' + job.mainRequestSeq;
      const pending = {type: expectedResultType, resolve: resolve, timer: null};
      job.mainPending.set(requestId, pending);

      const timerFn = getTimer(job.env, 'setTimeout');
      if (timerFn) {
        pending.timer = timerFn(function () {
          if (!job.mainPending.has(requestId)) return;
          job.mainPending.delete(requestId);
          resolve({ok: false, reason: 'timeout'});
        }, isFiniteNumber(timeoutMs) ? timeoutMs : TIMEOUTS.mainWorldMs);
      }

      const message = Object.assign({channel: CHANNEL, nonce: job.nonce, type: type, requestId: requestId}, payload || {});
      if (!postWindow(job, message)) {
        job.mainPending.delete(requestId);
        if (pending.timer !== null) clearTimer(job.env, pending.timer);
        resolve({ok: false, reason: 'unavailable'});
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Document listeners owned by a job
  // ---------------------------------------------------------------------------

  function addDocListener(job, target, type, listener) {
    if (!target || !isFunction(target.addEventListener)) return false;
    try {
      target.addEventListener(type, listener);
    } catch (_) {
      return false;
    }
    job.docListeners.push({target: target, type: type, listener: listener});
    return true;
  }

  function removeDocListeners(job) {
    if (!job || !Array.isArray(job.docListeners)) return;
    while (job.docListeners.length) {
      const entry = job.docListeners.pop();
      try {
        entry.target.removeEventListener(entry.type, entry.listener);
      } catch (_) {
        // The document may already be gone.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Terminal handling and cleanup
  // ---------------------------------------------------------------------------

  function cleanupJob(job) {
    if (!job || job.cleaned) return;
    job.cleaned = true;
    try {
      job.signal.abort();
    } catch (_) {
      // Signal abort is defensive.
    }
    const waiters = Array.from(job.waiters);
    job.waiters.clear();
    for (let index = 0; index < waiters.length; index += 1) {
      try {
        waiters[index].settle({ok: false, reason: 'aborted'});
      } catch (_) {
        // A waiter must never break cleanup.
      }
    }
    const pendingIds = Array.from(job.mainPending.keys());
    for (let index = 0; index < pendingIds.length; index += 1) {
      const pending = job.mainPending.get(pendingIds[index]);
      job.mainPending.delete(pendingIds[index]);
      if (pending.timer !== null) clearTimer(job.env, pending.timer);
      try {
        pending.resolve({ok: false, reason: 'aborted'});
      } catch (_) {
        // Ignore.
      }
    }
    removeDocListeners(job);
    releaseAttachmentPayloads(job);
    job.requestEvaluate = null;
  }

  function finish(job, event, finalState) {
    if (!job || job.finished) return false;
    if (finalState) emitState(job, finalState.state, finalState.stage);
    job.finished = true;
    job.seq += 1;
    sendRuntimeMessage(job.env, {type: 'GA_EVENT', jobId: job.jobId, seq: job.seq, event: event});
    try {
      cleanupJob(job);
    } catch (_) {
      // Cleanup is best effort; the terminal event is already out.
    }
    if (job.driver && job.driver.activeJob === job) job.driver.activeJob = null;
    return true;
  }

  function finishError(job, code, message, options) {
    if (!job || job.finished) return false;
    const opts = isObject(options) ? options : {};
    return finish(job, makeErrorEvent(code, message, {retryable: opts.retryable, detail: opts.detail}));
  }

  function finishResult(job, fields) {
    if (!job || job.finished) return false;
    const location = getLocation(job.env);
    const conversationId = conversationIdFromUrl(location && location.href);
    const answer = typeof fields.answer === 'string' ? fields.answer : '';
    const citations = Array.isArray(fields.citations) ? fields.citations.slice(0, MAX_CITATIONS) : [];
    const media = Array.isArray(fields.media) ? fields.media : [];
    const result = {
      state: asString(fields.state) || 'partial',
      answer: answer,
      answer_format: 'markdown',
      answer_chars: answer.length,
      citations: citations,
      media: media,
      conversation_id: fields.conversationId !== undefined ? fields.conversationId : conversationId,
      conversation_url: location && typeof location.href === 'string' ? location.href : null,
      flags: Array.isArray(fields.flags) ? fields.flags.slice() : [],
      timing: buildTiming(job),
      partial: fields.partial === true,
      truncated: fields.truncated === true
    };
    if (isObject(fields.approval)) result.approval = fields.approval;
    return finish(job, makeResultEvent(result));
  }

  function buildTiming(job) {
    const now = nowOf(job.env);
    const timing = {elapsed_ms: Math.max(0, Math.round(now - job.startedAt))};
    if (isFiniteNumber(job.acceptedAt)) timing.accepted_ms = Math.max(0, Math.round(job.acceptedAt - job.startedAt));
    return timing;
  }

  function finishCancelled(job) {
    if (!job || job.finished) return false;
    job.cancelled = true;
    return finish(
      job,
      makeErrorEvent('cancelled', 'job cancelled by request', {
        retryable: false,
        detail: {stage: job.stage || 'unknown'}
      }),
      {state: 'cancelled', stage: 'cancel'}
    );
  }

  // ---------------------------------------------------------------------------
  // Extraction helpers
  // ---------------------------------------------------------------------------

  function sanitizeCitations(list) {
    const out = [];
    if (!Array.isArray(list)) return out;
    const seen = new Set();
    for (let index = 0; index < list.length && out.length < MAX_CITATIONS; index += 1) {
      const item = list[index];
      if (!isObject(item)) continue;
      const url = asString(item.url);
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({
        title: asString(item.title) || asString(item.domain) || url,
        url: url,
        domain: asString(item.domain)
      });
    }
    return out;
  }

  function sanitizeMedia(list) {
    const out = [];
    if (!Array.isArray(list)) return out;
    const seen = new Set();
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index];
      if (!isObject(item)) continue;
      const url = asString(item.url);
      const kind = asString(item.kind) || 'media';
      if (!url || seen.has(kind + '|' + url)) continue;
      seen.add(kind + '|' + url);
      const entry = {kind: kind, url: url};
      if (typeof item.alt === 'string' && item.alt) entry.alt = item.alt;
      if (isFiniteNumber(item.width) && item.width > 0) entry.width = item.width;
      if (isFiniteNumber(item.height) && item.height > 0) entry.height = item.height;
      if (typeof item.mime === 'string' && item.mime) entry.mime = item.mime;
      out.push(entry);
    }
    return out;
  }

  function extractFromSnapshot(job, snapshot) {
    const flags = [];
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    let host = snapshot && snapshot.host ? snapshot.host : null;
    if (!host && job.surface === 'task' && selectors && isFunction(selectors.getTaskReport) && doc) {
      try {
        host = selectors.getTaskReport(doc);
      } catch (_) {
        host = null;
      }
    }
    if (!host) return {answer: '', citations: [], media: [], truncated: false, flags: flags};

    const extract = getExtractApi(job.env);
    if (!extract || !isFunction(extract.extractAnswer)) {
      uniquePush(flags, 'extract_unavailable');
      return {
        answer: typeof host.textContent === 'string' ? host.textContent.trim() : '',
        citations: [],
        media: [],
        truncated: false,
        flags: flags
      };
    }

    let result = null;
    try {
      const options = isFiniteNumber(job.params && job.params.maxAnswerBytes)
        ? {maxBytes: job.params.maxAnswerBytes}
        : undefined;
      result = extract.extractAnswer(host, options);
    } catch (_) {
      result = null;
    }
    if (!result) {
      uniquePush(flags, 'extract_failed');
      return {answer: '', citations: [], media: [], truncated: false, flags: flags};
    }

    let answer = typeof result.markdown === 'string' && result.markdown ? result.markdown : '';
    if (!answer && typeof result.text === 'string') answer = result.text;
    if (!answer && snapshot && typeof snapshot.answerText === 'string' && snapshot.answerText) {
      answer = snapshot.answerText.trim();
      uniquePush(flags, 'plain_text_fallback');
    }
    return {
      answer: answer,
      citations: sanitizeCitations(result.citations),
      media: sanitizeMedia(result.media),
      truncated: result.truncated === true,
      flags: flags
    };
  }

  function finishComplete(job, snapshot) {
    emitState(job, 'extracting', 'extract');
    const extracted = extractFromSnapshot(job, snapshot);
    const flags = job.flags.slice();
    for (let index = 0; index < extracted.flags.length; index += 1) uniquePush(flags, extracted.flags[index]);
    if (extracted.truncated) uniquePush(flags, 'truncated');
    if (!job.mainAdvisory.events && !job.mainAdvisory.ready) uniquePush(flags, 'main_world_unavailable');
    if (job.mainAdvisory.events) uniquePush(flags, 'stream_advisory');
    if (extracted.media.length) uniquePush(flags, 'media_url_only');
    if (snapshot && snapshot.hidden === true && snapshot.mainAdvisoryComplete !== true) {
      // Hidden tab completed on strong DOM evidence (footer + toolbar + settle),
      // not on a decoded network terminal marker.
      uniquePush(flags, 'hidden_settled_by_dom');
    }
    const hasContent = !!extracted.answer || extracted.media.length > 0;
    if (!hasContent) uniquePush(flags, 'empty_answer');
    finishResult(job, {
      state: hasContent ? 'complete' : 'partial',
      answer: extracted.answer,
      citations: extracted.citations,
      media: extracted.media,
      flags: flags,
      partial: !hasContent,
      truncated: extracted.truncated
    });
  }

  function finishPartial(job, snapshot, reason) {
    const extracted = extractFromSnapshot(job, snapshot);
    const flags = job.flags.slice();
    for (let index = 0; index < extracted.flags.length; index += 1) uniquePush(flags, extracted.flags[index]);
    uniquePush(flags, 'partial');
    if (reason) uniquePush(flags, reason);
    if (extracted.truncated) uniquePush(flags, 'truncated');
    finishResult(job, {
      state: 'partial',
      answer: extracted.answer,
      citations: extracted.citations,
      media: extracted.media,
      flags: flags,
      partial: true,
      truncated: extracted.truncated
    });
  }

  function finishOnError(job, snapshot) {
    const extracted = extractFromSnapshot(job, snapshot);
    if (extracted.answer || extracted.media.length) {
      finishPartial(job, snapshot, 'gemini_error');
      return;
    }
    finishError(job, 'gemini_error', 'Gemini reported an error while generating the response', {
      retryable: true,
      detail: {stage: 'completion'}
    });
  }

  function finishRequiresAction(job, snapshot, approval) {
    const flags = job.flags.slice();
    const meta = isObject(approval) ? approval : {};
    uniquePush(flags, 'needs_user_action');
    if (meta.kind === 'task_parked') uniquePush(flags, 'parked');
    else uniquePush(flags, 'approval_required');
    const extracted = extractFromSnapshot(job, snapshot);
    finishResult(job, {
      state: 'requires_action',
      answer: extracted.answer,
      citations: extracted.citations,
      media: extracted.media,
      flags: flags,
      partial: true,
      truncated: extracted.truncated,
      approval: {
        kind: typeof meta.kind === 'string' ? meta.kind : 'generic',
        action: typeof meta.action === 'string' ? meta.action : 'review',
        start_enabled: meta.startEnabled === true,
        auto_start: meta.autoStart === true,
        plan: typeof meta.plan === 'string' ? meta.plan.slice(0, 600) : null
      }
    });
  }

  function finishTimeout(job) {
    if (!job || job.finished) return;
    let snapshot = null;
    try {
      snapshot = buildSnapshot(job);
    } catch (_) {
      snapshot = null;
    }
    const extracted = snapshot
      ? extractFromSnapshot(job, snapshot)
      : {answer: '', citations: [], media: [], truncated: false, flags: []};
    if (extracted.answer || extracted.media.length) {
      const flags = job.flags.slice();
      uniquePush(flags, 'timed_out');
      uniquePush(flags, 'partial');
      finishResult(job, {
        state: 'partial',
        answer: extracted.answer,
        citations: extracted.citations,
        media: extracted.media,
        flags: flags,
        partial: true,
        truncated: extracted.truncated
      });
      return;
    }
    finishError(job, 'timeout', 'the turn did not complete before its deadline', {
      retryable: true,
      detail: {stage: job.stage || 'completion', elapsedMs: nowOf(job.env) - job.startedAt}
    });
  }

  // ---------------------------------------------------------------------------
  // Snapshot construction (DOM evidence -> completion.js inputs)
  // ---------------------------------------------------------------------------

  function buildSnapshot(job) {
    const env = job.env;
    const doc = getDocument(env) || {};
    const selectors = getSelectors(env);
    const now = nowOf(env);
    const baseline = job.baseline;

    let byTurn = null;
    if (selectors && isFunction(selectors.findByTurnBaseline) && baseline) {
      try {
        byTurn = selectors.findByTurnBaseline(doc, baseline);
      } catch (_) {
        byTurn = null;
      }
    }
    let assistants = [];
    if (selectors && isFunction(selectors.getAssistantResponseHosts)) {
      try {
        assistants = selectors.getAssistantResponseHosts(doc);
      } catch (_) {
        assistants = [];
      }
    }
    const newAssistants = byTurn && Array.isArray(byTurn.newAssistantHosts) ? byTurn.newAssistantHosts : [];
    const host = newAssistants.length ? newAssistants[newAssistants.length - 1] : null;

    let body = null;
    let footer = null;
    let toolbar = null;
    let thoughts = [];
    let mediaHost = null;
    let stoppedMarker = false;
    if (host && selectors) {
      if (isFunction(selectors.getAssistantBody)) {
        try {
          body = selectors.getAssistantBody(host);
        } catch (_) {
          body = null;
        }
      }
      if (isFunction(selectors.getAssistantFooter)) {
        try {
          footer = selectors.getAssistantFooter(host);
        } catch (_) {
          footer = null;
        }
      }
      if (isFunction(selectors.getAssistantToolbar)) {
        try {
          toolbar = selectors.getAssistantToolbar(host);
        } catch (_) {
          toolbar = null;
        }
      }
      if (isFunction(selectors.getThoughtsContainers)) {
        try {
          thoughts = selectors.getThoughtsContainers(host);
        } catch (_) {
          thoughts = [];
        }
      }
      if (isFunction(selectors.getGeneratedImage)) {
        try {
          mediaHost = selectors.getGeneratedImage(host);
        } catch (_) {
          mediaHost = null;
        }
      }
      if (isFunction(selectors.hasStoppedMarker)) {
        try {
          stoppedMarker = !!selectors.hasStoppedMarker(host);
        } catch (_) {
          stoppedMarker = false;
        }
      }
    }

    const answerText = body && typeof body.textContent === 'string' ? body.textContent : '';
    const thoughtsLength = sumTextLength(thoughts);
    const thoughtsGrowing = thoughtsLength > (job.lastThoughtsLen || 0);
    job.lastThoughtsLen = thoughtsLength;

    let progress = false;
    if (selectors && isFunction(selectors.getStatusIndicators)) {
      try {
        progress = selectors.getStatusIndicators(doc).length > 0;
      } catch (_) {
        progress = false;
      }
    }

    let errorText = '';
    if (selectors && isFunction(selectors.getErrorMessages)) {
      try {
        const hosts = selectors.getErrorMessages(doc);
        const baseline = Array.isArray(job.errorBaseline) ? job.errorBaseline : [];
        const parts = [];
        for (let index = 0; index < hosts.length && parts.length < 3; index += 1) {
          const errorHost = hosts[index];
          const text = elementText(errorHost, 600);
          if (!text) continue;
          // Errors that were already on screen before this turn was sent are
          // stale (a previous snackbar, a rate-limit toast) and must not latch
          // this job as failed.
          if (baseline.indexOf(text) !== -1) continue;
          if (host && errorHost !== host) {
            const turnHost = closestAssistantTurn(errorHost, selectors);
            if (turnHost && turnHost !== host) continue;
          }
          parts.push(text);
        }
        errorText = parts.join(' ').slice(0, 2000);
      } catch (_) {
        errorText = '';
      }
    }

    const completion = getCompletionApi(env);
    let fingerprint = null;
    if (host && completion && isFunction(completion.fingerprintTurn)) {
      try {
        fingerprint = completion.fingerprintTurn(host);
      } catch (_) {
        fingerprint = null;
      }
    }
    if (!fingerprint) {
      fingerprint = 'ga-fallback:' + answerText.length + ':' + (mediaHost ? 1 : 0) + ':' + (footer ? 1 : 0);
    }

    const taskRunning = job.surface === 'task' && selectors && isFunction(selectors.taskIsRunning)
      ? safeBoolean(selectors.taskIsRunning, doc)
      : false;
    const taskParked = job.surface === 'task' && selectors && isFunction(selectors.taskIsParked)
      ? safeBoolean(selectors.taskIsParked, doc)
      : false;
    const taskNeedsUser = job.surface === 'task' && selectors && isFunction(selectors.taskNeedsUser)
      ? safeBoolean(selectors.taskNeedsUser, doc)
      : false;
    const taskError = job.surface === 'task' && selectors && isFunction(selectors.taskHasError)
      ? safeBoolean(selectors.taskHasError, doc)
      : false;
    // Toggle-independent evidence: Gemini may reset the Chat/Task control after
    // a send, but the approval/auth/parked hosts stay in the conversation.
    const taskAttention = job.surface === 'task' && selectors && isFunction(selectors.getTaskAttention)
      ? safeFind(selectors.getTaskAttention, doc)
      : null;
    const plan = selectors && isFunction(selectors.findDeepResearchPlan)
      ? safeFind(selectors.findDeepResearchPlan, doc)
      : null;
    // A plan card that was already on screen before this prompt was sent is
    // not this turn's gate.
    const planPresent = !!(plan && plan.present === true) && job.planBaselinePresent !== true;

    const hidden = doc.visibilityState === 'hidden';
    const footerComplete = !!(footer && selectors && isFunction(selectors.footerIsComplete) && safeBoolean(selectors.footerIsComplete, footer));
    const toolbarNonEmpty = !!(toolbar && selectors && isFunction(selectors.isToolbarNonEmpty) && safeBoolean(selectors.isToolbarNonEmpty, toolbar));
    // Completion authority stays the DOM conjunction. `networkFinal` only
    // unlocks the hidden-tab branch of that predicate: a decoded MAIN terminal
    // marker when the observer has one, otherwise the same positive footer +
    // toolbar evidence the visible branch requires (recorded as a flag).
    const networkFinal =
      job.mainAdvisory.complete === true || (hidden && footerComplete && toolbarNonEmpty);
    return {
      host: host,
      assistantCount: assistants.length,
      newAssistantCount: newAssistants.length,
      turnId: byTurn ? byTurn.turnId : null,
      stopVisible: !!(selectors && isFunction(selectors.findStopButton) && safeFind(selectors.findStopButton, doc)),
      footerPresent: !!footer,
      footerComplete: footerComplete,
      toolbarNonEmpty: toolbarNonEmpty,
      stoppedMarker: stoppedMarker,
      thinking: thoughtsGrowing,
      progress: progress || taskRunning,
      loading: false,
      errorText: errorText,
      answerText: answerText,
      textLen: answerText.length,
      mediaCount: mediaHost ? 1 : 0,
      fingerprint: fingerprint,
      hidden: hidden,
      visibilityState: doc.visibilityState || 'visible',
      streamOpened: job.mainAdvisory.streamOpened === true,
      networkFinal: networkFinal,
      mainAdvisoryComplete: job.mainAdvisory.complete === true,
      taskRunning: taskRunning,
      taskParked: taskParked,
      taskParkedExplicit: !!(taskAttention && taskAttention.parked),
      taskNeedsUser: taskNeedsUser || !!(taskAttention && taskAttention.needsUser),
      taskApproval: !!(taskAttention && (taskAttention.approvalHosts > 0 || taskAttention.approvalButton !== null)),
      taskApprovalEnabled: !!(taskAttention && taskAttention.approvalButton !== null),
      taskError: taskError || !!(taskAttention && taskAttention.error),
      planPresent: planPresent,
      planStartEnabled: !!(plan && plan.startEnabled === true),
      planText: plan && typeof plan.planText === 'string' ? plan.planText : '',
      now: now
    };
  }

  // Closest assistant turn containing `el`, using the selectors module's own
  // response ladder. Used to ignore error markers from older turns.
  function closestAssistantTurn(el, selectors) {
    if (!el || typeof el.closest !== 'function') return null;
    const ladder = selectors && selectors.SELECTORS && Array.isArray(selectors.SELECTORS.assistantResponse)
      ? selectors.SELECTORS.assistantResponse
      : [];
    for (let index = 0; index < ladder.length; index += 1) {
      try {
        const found = el.closest(ladder[index]);
        if (found) return found;
      } catch (_) {
        // Invalid selector for this engine: try the next one.
      }
    }
    return null;
  }

  function safeBoolean(fn, argument) {
    try {
      return fn(argument) === true;
    } catch (_) {
      return false;
    }
  }

  function safeFind(fn, argument) {
    try {
      return fn(argument);
    } catch (_) {
      return null;
    }
  }

  function safeSelectSurface(selectors, doc, surface) {
    try {
      return selectors.selectSurface(doc, surface) === true;
    } catch (_) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Completion watching (event-driven)
  // ---------------------------------------------------------------------------

  function createFallbackTracker() {
    let lastFingerprint = null;
    let fingerprintSince = null;
    let lastNow = 0;
    return {
      observe(nowValue, snapshot) {
        let now = isFiniteNumber(nowValue) ? nowValue : isFiniteNumber(snapshot.now) ? snapshot.now : 0;
        if (now < lastNow) now = lastNow;
        lastNow = now;
        const fingerprint = typeof snapshot.fingerprint === 'string' ? snapshot.fingerprint : '';
        if (fingerprint !== lastFingerprint) {
          lastFingerprint = fingerprint;
          fingerprintSince = now;
        }
        const windowMs = snapshot.hidden ? TIMEOUTS.hiddenSettleWindowMs : TIMEOUTS.settleWindowMs;
        const stable = fingerprintSince !== null && now - fingerprintSince >= windowMs;
        const complete = !snapshot.stopVisible &&
          !snapshot.thinking &&
          !snapshot.progress &&
          snapshot.footerComplete &&
          snapshot.toolbarNonEmpty &&
          (snapshot.textLen > 0 || snapshot.mediaCount > 0) &&
          stable;
        let state = 'settling';
        if (snapshot.stoppedMarker) state = 'stopped';
        else if (snapshot.errorText) state = 'error';
        else if (complete) state = 'complete';
        else if (snapshot.stopVisible || snapshot.thinking || snapshot.progress) state = 'streaming';
        else if (snapshot.textLen > 0) state = 'partial';
        return {complete: complete, confidence: complete ? 'high' : 'low', state: state, reasons: [], partial: !complete, fingerprint: fingerprint};
      }
    };
  }

  function emitTransitions(job, snapshot, evaluation) {
    if (!job || job.finished) return;
    let state = null;
    if (evaluation.state === 'stopped') state = null;
    else if (snapshot.stopVisible && snapshot.textLen === 0) state = 'thinking';
    else if (snapshot.textLen > 0 && !evaluation.complete) state = 'streaming';
    else if (evaluation.state === 'settling') state = 'settling';
    if (!state || state === job.lastState) return;
    emitState(job, state, 'observe');
  }

  function handleEvaluation(job, snapshot, evaluation) {
    if (job.finished) return true;
    if (evaluation.state === 'stopped') {
      finishPartial(job, snapshot, 'stopped');
      return true;
    }
    if (evaluation.state === 'error') {
      finishOnError(job, snapshot);
      return true;
    }
    if (evaluation.complete) {
      finishComplete(job, snapshot);
      return true;
    }

    // Deep Research plan gate (ordinary chat UI). A plan that auto-starts
    // keeps running; one that stays on screen past the grace window is a
    // human decision and must be surfaced instead of burning the deadline.
    if (snapshot.planPresent) {
      if (snapshot.stopVisible || snapshot.textLen > 0) {
        // Research started (auto-start or a human click): keep watching.
        job.planSeenAt = null;
      } else {
        if (!isFiniteNumber(job.planSeenAt)) job.planSeenAt = snapshot.now;
        if (snapshot.now - job.planSeenAt >= PLAN_GRACE_MS) {
          finishRequiresAction(job, snapshot, {
            kind: job.surface === 'task' ? 'task_approval' : 'deep_research_plan',
            action: 'start_research',
            startEnabled: snapshot.planStartEnabled === true,
            autoStart: false,
            plan: snapshot.planText || null
          });
          return true;
        }
      }
    } else if (job.planSeenAt !== null) {
      job.planSeenAt = null;
    }

    if (job.surface === 'task') {
      if (snapshot.taskError) {
        finishError(job, 'gemini_error', 'Gemini reported an error for this task', {
          retryable: true,
          detail: {stage: 'task'}
        });
        return true;
      }
      if (snapshot.taskNeedsUser) {
        finishRequiresAction(job, snapshot, {
          kind: 'task_approval',
          action: 'approve_task',
          startEnabled: snapshot.taskApprovalEnabled === true,
          autoStart: false
        });
        return true;
      }
      if (snapshot.taskParkedExplicit) {
        finishRequiresAction(job, snapshot, {
          kind: 'task_parked',
          action: 'resume_task',
          startEnabled: false,
          autoStart: false
        });
        return true;
      }
      if (snapshot.taskParked) emitState(job, 'parked', 'task');
      if (snapshot.taskRunning) job.taskRunningSeen = true;
      const selectors = getSelectors(job.env);
      const doc = getDocument(job.env);
      if (
        selectors &&
        doc &&
        isFunction(selectors.taskIsComplete) &&
        (job.taskRunningSeen || snapshot.newAssistantCount > 0) &&
        safeBoolean(selectors.taskIsComplete, doc)
      ) {
        finishComplete(job, snapshot);
        return true;
      }
    }
    return false;
  }

  function settleWindowMs(job) {
    const doc = getDocument(job.env);
    return doc && doc.visibilityState === 'hidden' ? TIMEOUTS.hiddenSettleWindowMs : TIMEOUTS.settleWindowMs;
  }

  // The conversation subtree is the only place a turn can change. When the
  // selectors module cannot name a root, the whole document stays the target.
  function mutationWatchTarget(doc, selectors) {
    if (doc && selectors && isFunction(selectors.getConversationRoot)) {
      try {
        const root = selectors.getConversationRoot(doc);
        if (root && typeof root.nodeType === 'number') return root;
      } catch (_) {
        // Fall through to the document.
      }
    }
    return doc ? doc.documentElement || doc : null;
  }

  function startCompletionWatch(job) {
    return new Promise(function (resolve) {
      const env = job.env;
      const doc = getDocument(env);
      const win = getWindow(env);
      const selectors = getSelectors(env);
      const Observer = getMutationObserver(env);
      const timerFn = getTimer(env, 'setTimeout');
      const clearFn = getTimer(env, 'clearTimeout');
      const watchOptions = {childList: true, subtree: true, attributes: true, characterData: true};
      let target = mutationWatchTarget(doc, selectors);

      let observer = null;
      let batchTimer = null;
      let settleTimer = null;
      let stallTimer = null;
      let hardTimer = null;
      let planTimer = null;
      let done = false;

      function clearBatchTimer() {
        if (batchTimer === null) return;
        if (clearFn) clearFn(batchTimer);
        batchTimer = null;
      }

      function clearPlanTimer() {
        if (planTimer === null) return;
        if (clearFn) clearFn(planTimer);
        planTimer = null;
      }

      function cleanup() {
        if (done) return;
        done = true;
        if (observer) {
          try {
            observer.disconnect();
          } catch (_) {
            // Already gone.
          }
          observer = null;
        }
        clearBatchTimer();
        clearPlanTimer();
        if (settleTimer !== null) {
          if (clearFn) clearFn(settleTimer);
          settleTimer = null;
        }
        if (stallTimer !== null) {
          if (clearFn) clearFn(stallTimer);
          stallTimer = null;
        }
        if (hardTimer !== null) {
          if (clearFn) clearFn(hardTimer);
          hardTimer = null;
        }
        job.signal.removeEventListener('abort', onAbort);
        job.requestEvaluate = null;
        resolve();
      }

      function onAbort() {
        cleanup();
      }

      function armStall() {
        if (!timerFn) return;
        if (stallTimer !== null && clearFn) clearFn(stallTimer);
        stallTimer = timerFn(function () {
          stallTimer = null;
          if (job.finished) {
            cleanup();
            return;
          }
          finishTimeout(job);
          cleanup();
        }, TIMEOUTS.streamStallMs);
      }

      function armSettle(delay) {
        if (!timerFn) return;
        if (settleTimer !== null && clearFn) clearFn(settleTimer);
        settleTimer = timerFn(onSettle, isFiniteNumber(delay) ? delay : settleWindowMs(job));
      }

      // A static plan card may not produce another mutation, so the grace
      // window needs its own one-shot timer (never a repeating poll).
      function armPlanCheck(delay) {
        if (!timerFn) return;
        clearPlanTimer();
        planTimer = timerFn(function () {
          planTimer = null;
          if (job.finished) {
            cleanup();
            return;
          }
          const outcome = evaluateNow();
          if (handle(outcome.snapshot, outcome.evaluation)) return;
          if (outcome.snapshot.planPresent && isFiniteNumber(job.planSeenAt)) {
            armPlanCheck(Math.max(200, PLAN_GRACE_MS - (outcome.snapshot.now - job.planSeenAt)));
          }
        }, Math.max(200, isFiniteNumber(delay) ? delay : PLAN_GRACE_MS));
      }

      function evaluateNow() {
        const snapshot = buildSnapshot(job);
        const tracker = job.tracker;
        const evaluation = tracker
          ? tracker.observe(snapshot.now, snapshot)
          : {complete: false, confidence: 'none', state: 'unknown', reasons: [], partial: false, fingerprint: null};
        emitTransitions(job, snapshot, evaluation);
        return {snapshot: snapshot, evaluation: evaluation};
      }

      function handle(snapshot, evaluation) {
        if (handleEvaluation(job, snapshot, evaluation)) {
          cleanup();
          return true;
        }
        return false;
      }

      function trackSettleBudget(snapshot) {
        if (job.lastFingerprint !== snapshot.fingerprint) {
          job.lastFingerprint = snapshot.fingerprint;
          job.settlingSince = null;
        }
      }

      function onSettle() {
        settleTimer = null;
        if (job.finished) {
          cleanup();
          return;
        }
        const outcome = evaluateNow();
        if (handle(outcome.snapshot, outcome.evaluation)) return;
        trackSettleBudget(outcome.snapshot);
        if (outcome.evaluation.state === 'settling' && outcome.snapshot.footerComplete && outcome.snapshot.toolbarNonEmpty) {
          // Never re-arm forever: the settle budget is the bound on how long
          // "looks complete but is not settled yet" may last.
          if (!isFiniteNumber(job.settlingSince)) job.settlingSince = outcome.snapshot.now;
          if (outcome.snapshot.now - job.settlingSince > TIMEOUTS.settleBudgetMs) {
            finishTimeout(job);
            cleanup();
            return;
          }
          armSettle(settleWindowMs(job));
        }
        if (outcome.snapshot.planPresent) armPlanCheck(PLAN_GRACE_MS);
        else clearPlanTimer();
      }

      function retarget() {
        if (!observer || !doc) return;
        const next = mutationWatchTarget(doc, selectors);
        if (!next || next === target) return;
        // Only move off a root that left the document: a live root stays
        // authoritative even if a higher-priority selector node appears.
        if (target && target !== doc && target.isConnected !== false) return;
        try {
          observer.disconnect();
          observer.observe(next, watchOptions);
          target = next;
        } catch (_) {
          // Keep the previous target; the settle/hard timers still bound us.
        }
      }

      function onMutations() {
        clearBatchTimer();
        if (job.finished) {
          cleanup();
          return;
        }
        retarget();
        job.lastMutationAt = nowOf(env);
        armStall();
        const outcome = evaluateNow();
        if (handle(outcome.snapshot, outcome.evaluation)) return;
        trackSettleBudget(outcome.snapshot);
        if (outcome.evaluation.state === 'settling') {
          if (job.settlingSince === null || job.settlingSince === undefined) {
            job.settlingSince = outcome.snapshot.now;
          } else if (outcome.snapshot.now - job.settlingSince > TIMEOUTS.settleBudgetMs) {
            finishTimeout(job);
            cleanup();
            return;
          }
          armSettle(settleWindowMs(job));
        } else {
          job.settlingSince = null;
          if (outcome.snapshot.footerComplete && outcome.snapshot.toolbarNonEmpty) armSettle(settleWindowMs(job));
        }
        if (outcome.snapshot.planPresent) armPlanCheck(PLAN_GRACE_MS);
        else clearPlanTimer();
      }

      // One-shot coalescing: a burst of mutations schedules exactly one
      // evaluation; a terminal outcome cancels the pending timer in cleanup().
      function scheduleMutations() {
        if (!timerFn) {
          onMutations();
          return;
        }
        if (batchTimer !== null) return;
        batchTimer = timerFn(function () {
          batchTimer = null;
          onMutations();
        }, MUTATION_DEBOUNCE_MS);
      }

      job.requestEvaluate = onMutations;

      if (job.signal.aborted) {
        cleanup();
        return;
      }
      job.signal.addEventListener('abort', onAbort);

      if (doc) {
        addDocListener(job, doc, 'visibilitychange', onMutations);
        addDocListener(job, doc, 'resume', onMutations);
      }
      if (win) addDocListener(job, win, 'pageshow', onMutations);

      if (Observer && target) {
        try {
          observer = new Observer(function () {
            scheduleMutations();
          });
          observer.observe(target, watchOptions);
        } catch (_) {
          observer = null;
        }
      }

      if (!Observer && !timerFn) {
        finishError(job, 'internal_error', 'no mutation observer or timers are available', {retryable: false});
        cleanup();
        return;
      }

      if (timerFn) {
        hardTimer = timerFn(function () {
          hardTimer = null;
          if (job.finished) {
            cleanup();
            return;
          }
          finishTimeout(job);
          cleanup();
        }, remainingHardMs(job));
      }
      armStall();

      const initial = evaluateNow();
      if (handle(initial.snapshot, initial.evaluation)) return;
      if (initial.evaluation.state === 'settling') armSettle(settleWindowMs(job));
      if (initial.snapshot.planPresent) armPlanCheck(PLAN_GRACE_MS);
    });
  }

  async function observeCompletion(job) {
    const completion = getCompletionApi(job.env);
    const doc = getDocument(job.env);
    const selectors = getSelectors(job.env);
    if (!job.baseline && selectors && isFunction(selectors.captureBaseline) && doc) {
      job.baseline = selectors.captureBaseline(doc);
    }
    const baselineAssistantCount = job.baseline && isFiniteNumber(job.baseline.assistantCount)
      ? job.baseline.assistantCount
      : 0;
    if (completion && isFunction(completion.createTurnTracker)) {
      job.tracker = completion.createTurnTracker({
        baseline: {assistantCount: baselineAssistantCount},
        hidden: !!(doc && doc.visibilityState === 'hidden'),
        settleMs: TIMEOUTS.settleWindowMs,
        hiddenSettleMs: TIMEOUTS.hiddenSettleWindowMs
      });
    } else {
      job.tracker = createFallbackTracker();
    }
    await startCompletionWatch(job);
  }

  // ---------------------------------------------------------------------------
  // Surface, editor and mode resolution
  // ---------------------------------------------------------------------------

  async function resolveSurface(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) {
      return {ok: false, code: 'internal_error', message: 'selectors module unavailable', retryable: false};
    }
    const taskActive = isFunction(selectors.isTaskSurfaceActive) ? safeBoolean(selectors.isTaskSurfaceActive, doc) : false;
    const wanted = requestedSurface(job.method, job.params, taskActive);
    const temporary = isFunction(selectors.isTemporaryChat) ? safeBoolean(selectors.isTemporaryChat, doc) : false;

    if (wanted === 'task') {
      if (temporary) {
        return {
          ok: false,
          code: 'temporary_chat_requires_new_chat',
          message: 'Task mode is not available in Temporary Chat',
          retryable: false
        };
      }
      if (!isFunction(selectors.findSurfaceSwitch) || !safeFind(selectors.findSurfaceSwitch, doc)) {
        return {ok: false, code: 'task_unsupported', message: 'Task mode toggle is not available on this page', retryable: false};
      }
      if (!taskActive) {
        const clicked = isFunction(selectors.selectSurface) ? safeSelectSurface(selectors, doc, 'task') : false;
        if (!clicked) return {ok: false, code: 'task_unsupported', message: 'Task mode could not be selected', retryable: false};
        const active = await waitFor(job, function () {
          return isFunction(selectors.isTaskSurfaceActive) && safeBoolean(selectors.isTaskSurfaceActive, doc);
        }, {timeoutMs: TIMEOUTS.surfaceMs});
        if (!active.ok) {
          if (active.reason === 'aborted') return {ok: false, code: 'aborted', message: 'cancelled'};
          return {ok: false, code: 'task_unsupported', message: 'Task mode did not become active', retryable: true};
        }
      }
      return {ok: true, surface: 'task'};
    }

    // Chat surface.
    let state = null;
    if (isFunction(selectors.getSurfaceSwitchState)) {
      try {
        state = selectors.getSurfaceSwitchState(doc);
      } catch (_) {
        state = null;
      }
    }
    if (state && Array.isArray(state.options) && state.options.length) {
      const chatOption = state.options.find(function (option) { return option.surface === 'chat'; });
      const taskOption = state.options.find(function (option) { return option.surface === 'task'; });
      if (chatOption && taskOption && chatOption.pressed && taskOption.pressed) {
        return {ok: false, code: 'bad_request', message: 'surface toggle state is ambiguous', retryable: false};
      }
      if (taskOption && taskOption.pressed) {
        const clicked = isFunction(selectors.selectSurface) ? safeSelectSurface(selectors, doc, 'chat') : false;
        if (!clicked) return {ok: false, code: 'bad_request', message: 'Chat mode could not be selected', retryable: false};
        const active = await waitFor(job, function () {
          if (!isFunction(selectors.getSurfaceSwitchState)) return true;
          try {
            return selectors.getSurfaceSwitchState(doc).surface === 'chat';
          } catch (_) {
            return false;
          }
        }, {timeoutMs: TIMEOUTS.surfaceMs});
        if (!active.ok) {
          if (active.reason === 'aborted') return {ok: false, code: 'aborted', message: 'cancelled'};
          return {ok: false, code: 'bad_request', message: 'Chat mode did not become active', retryable: true};
        }
      }
    }
    return {ok: true, surface: 'chat'};
  }

  async function findEditorForJob(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) return {ok: false, frontend: null, reason: 'unavailable'};

    function resolve() {
      if (job.surface === 'task' && isFunction(selectors.findTaskComposerInfo)) {
        try {
          const taskInfo = selectors.findTaskComposerInfo(doc);
          if (taskInfo && taskInfo.el) return taskInfo;
        } catch (_) {
          // Fall through to the generic editor.
        }
      }
      if (isFunction(selectors.findEditorInfo)) {
        try {
          return selectors.findEditorInfo(doc);
        } catch (_) {
          return {el: null, kind: null, frontend: null};
        }
      }
      return {el: null, kind: null, frontend: null};
    }

    const initial = resolve();
    if (initial && initial.el) {
      return {ok: true, el: initial.el, kind: initial.kind || null, frontend: initial.frontend || null};
    }
    const waited = await waitFor(job, function () {
      const info = resolve();
      return info && info.el ? info : false;
    }, {timeoutMs: TIMEOUTS.editorMs});
    if (!waited.ok) {
      return {ok: false, frontend: initial ? initial.frontend : null, reason: waited.reason};
    }
    return {
      ok: true,
      el: waited.value.el,
      kind: waited.value.kind || null,
      frontend: waited.value.frontend || null
    };
  }

  function normalizeModeName(value) {
    return collapseWhitespace(value).toLowerCase();
  }

  function splitModePath(mode) {
    const parts = String(mode == null ? '' : mode)
      .split(/\s*(?:\/|>|::|\||,)\s*/)
      .map(function (part) { return part.trim(); })
      .filter(Boolean);
    return parts.length ? parts : [collapseWhitespace(mode)];
  }

  function modeLabel(el) {
    if (!el) return '';
    const aria = getAttribute(el, 'aria-label') || '';
    return normalizeModeName(aria + ' ' + elementText(el, 300));
  }

  function labelMatches(label, wanted) {
    const haystack = normalizeModeName(label);
    const needle = normalizeModeName(wanted);
    if (!haystack || !needle) return false;
    if (haystack.indexOf(needle) !== -1) return true;
    const tokens = needle.split(/\s+/).filter(Boolean);
    if (tokens.length < 2) return false;
    return tokens.every(function (token) { return haystack.indexOf(token) !== -1; });
  }

  function itemIsSelected(el) {
    if (!el) return false;
    if (getAttribute(el, 'aria-checked') === 'true') return true;
    if (getAttribute(el, 'aria-selected') === 'true') return true;
    if (getAttribute(el, 'aria-pressed') === 'true') return true;
    const className = typeof el.className === 'string' ? el.className : '';
    if (/(?:^|\s)(?:selected|active|checked|is-selected)(?:\s|$)/.test(className)) return true;
    if (isFunction(el.querySelector)) {
      try {
        if (el.querySelector('[aria-checked="true"], [aria-selected="true"], .selected, .active')) return true;
      } catch (_) {
        // Ignore a hostile selector engine.
      }
    }
    return false;
  }

  function pickModeItem(items, wanted) {
    if (!Array.isArray(items) || !wanted) return null;
    const exact = [];
    const partial = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || isDisabledControl(item)) continue;
      const label = modeLabel(item);
      if (!label || UPSELL_WORDS.test(label)) continue;
      const needle = normalizeModeName(wanted);
      if (label === needle) exact.push(item);
      else if (labelMatches(label, wanted)) partial.push(item);
    }
    if (exact.length) return exact[0];
    if (partial.length) return partial[0];
    return null;
  }

  function pressEscape(job) {
    const doc = getDocument(job.env);
    const win = getWindow(job.env);
    const KeyboardEventCtor = (win && win.KeyboardEvent) || global.KeyboardEvent;
    if (!doc || !isFunction(doc.dispatchEvent) || !isFunction(KeyboardEventCtor)) return false;
    try {
      doc.dispatchEvent(new KeyboardEventCtor('keydown', {key: 'Escape', code: 'Escape', bubbles: true, cancelable: true}));
      return true;
    } catch (_) {
      return false;
    }
  }

  function modeLabelMatchesCurrent(job, parts) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.modeMenuButton)) return false;
    const button = safeFind(selectors.modeMenuButton, doc);
    if (!button) return false;
    const label = modeLabel(button);
    if (!label) return false;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (normalizeModeName(part).length < 3) continue;
      if (labelMatches(label, part)) return true;
    }
    return false;
  }

  async function openModeMenu(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.modeMenuButton) || !isFunction(selectors.modeMenuItems)) {
      return {ok: false, reason: 'selector_unavailable'};
    }
    const button = safeFind(selectors.modeMenuButton, doc);
    if (!button) return {ok: false, reason: 'menu_button_missing'};
    if (!clickElement(button)) return {ok: false, reason: 'menu_button_unclickable'};
    const opened = await waitFor(job, function () {
      try {
        return selectors.modeMenuItems(doc).length > 0;
      } catch (_) {
        return false;
      }
    }, {timeoutMs: TIMEOUTS.modeMs});
    if (!opened.ok) {
      pressEscape(job);
      return {ok: false, reason: opened.reason === 'aborted' ? 'aborted' : 'menu_not_found'};
    }
    return {ok: true, button: button};
  }

  function closeModeMenu(job, button) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.modeMenuItems)) return;
    let items = [];
    try {
      items = selectors.modeMenuItems(doc);
    } catch (_) {
      items = [];
    }
    if (!items.length) return;
    const target = button || (isFunction(selectors.modeMenuButton) ? safeFind(selectors.modeMenuButton, doc) : null);
    if (target) clickElement(target);
    try {
      items = selectors.modeMenuItems(doc);
    } catch (_) {
      items = [];
    }
    if (items.length) pressEscape(job);
  }

  async function ensureMode(job, mode) {
    const wanted = typeof mode === 'string' ? collapseWhitespace(mode) : '';
    if (!wanted || /^auto$/i.test(wanted) || /^default$/i.test(wanted)) return {ok: true, selected: false};
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.modeMenuButton) || !isFunction(selectors.modeMenuItems)) {
      return {ok: false, reason: 'selector_unavailable'};
    }
    const parts = splitModePath(wanted);

    const opened = await openModeMenu(job);
    if (!opened.ok) return {ok: false, reason: opened.reason};

    let items = [];
    try {
      items = selectors.modeMenuItems(doc);
    } catch (_) {
      items = [];
    }
    const choice = pickModeItem(items, parts[0]);
    if (!choice) {
      closeModeMenu(job, opened.button);
      return {ok: false, reason: 'mode_not_found'};
    }
    clickElement(choice);

    if (parts.length > 1) {
      const submenu = await waitFor(job, function () {
        let list = [];
        try {
          list = selectors.modeMenuItems(doc);
        } catch (_) {
          list = [];
        }
        return pickModeItem(list, parts[1]) ? true : false;
      }, {timeoutMs: TIMEOUTS.modeMs});
      if (!submenu.ok) {
        closeModeMenu(job, opened.button);
        return {ok: false, reason: submenu.reason === 'aborted' ? 'aborted' : 'submode_not_found'};
      }
      let subItems = [];
      try {
        subItems = selectors.modeMenuItems(doc);
      } catch (_) {
        subItems = [];
      }
      const subChoice = pickModeItem(subItems, parts[1]);
      if (subChoice) clickElement(subChoice);
    }

    const closed = await waitFor(job, function () {
      try {
        return selectors.modeMenuItems(doc).length === 0;
      } catch (_) {
        return true;
      }
    }, {timeoutMs: 3000});
    if (!closed.ok && closed.reason !== 'aborted') pressEscape(job);

    if (!modeLabelMatchesCurrent(job, parts)) {
      closeModeMenu(job, opened.button);
      return {ok: false, reason: 'not_verified'};
    }
    return {ok: true, selected: true};
  }

  // ---------------------------------------------------------------------------
  // Tools ("Upload & tools" menu: Search Google, Deep research, Canvas, ...)
  // ---------------------------------------------------------------------------

  function normalizeToolList(value) {
    const out = [];
    if (!Array.isArray(value)) return out;
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      if (typeof item !== 'string') continue;
      const label = collapseWhitespace(item).slice(0, MAX_TOOL_LABEL_CHARS);
      if (label && out.indexOf(label) === -1) out.push(label);
      if (out.length >= MAX_TOOLS) break;
    }
    return out;
  }

  async function openToolMenu(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.toolMenuButton) || !isFunction(selectors.toolMenuItems)) {
      return {ok: false, reason: 'selector_unavailable'};
    }
    const button = safeFind(selectors.toolMenuButton, doc);
    if (!button) return {ok: false, reason: 'menu_button_missing'};
    if (!clickElement(button)) return {ok: false, reason: 'menu_button_unclickable'};
    const opened = await waitFor(job, function () {
      try {
        return selectors.toolMenuItems(doc).length > 0;
      } catch (_) {
        return false;
      }
    }, {timeoutMs: TIMEOUTS.modeMs});
    if (!opened.ok) {
      pressEscape(job);
      return {ok: false, reason: opened.reason === 'aborted' ? 'aborted' : 'menu_not_found'};
    }
    return {ok: true, button: button};
  }

  function closeToolMenu(job, button) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) return;
    if (button && isConnected(button)) clickElement(button);
    else pressEscape(job);
    try {
      if (isFunction(selectors.toolMenuItems) && selectors.toolMenuItems(doc).length) pressEscape(job);
    } catch (_) {
      // Closing is best effort; the next wait is bounded anyway.
    }
  }

  async function ensureTools(job, tools) {
    const wanted = normalizeToolList(tools);
    if (!wanted.length) return {ok: true, applied: []};
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (
      !selectors ||
      !doc ||
      !isFunction(selectors.toolMenuButton) ||
      !isFunction(selectors.findToolMenuItem) ||
      !isFunction(selectors.isToolActive)
    ) {
      return {ok: false, code: 'tool_unavailable', tool: wanted[0], reason: 'selector_unavailable'};
    }
    if (isFunction(selectors.isTemporaryChat) && safeBoolean(selectors.isTemporaryChat, doc)) {
      for (let index = 0; index < wanted.length; index += 1) {
        const spec = isFunction(selectors.resolveToolSpec) ? selectors.resolveToolSpec(wanted[index]) : null;
        if (spec && spec.requiresNewChat) {
          return {ok: false, code: 'temporary_chat_requires_new_chat', tool: wanted[index]};
        }
      }
    }

    const applied = [];
    for (let index = 0; index < wanted.length; index += 1) {
      const tool = wanted[index];
      if (selectors.isToolActive(doc, tool)) {
        applied.push(tool);
        continue;
      }
      const opened = await openToolMenu(job);
      if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: tool};
      if (!opened.ok) return {ok: false, code: 'tool_unavailable', tool: tool, reason: opened.reason};

      let clicked = selectors.clickToolMenuItem(doc, tool);
      const spec = isFunction(selectors.resolveToolSpec) ? selectors.resolveToolSpec(tool) : null;
      if ((!clicked || clicked.ok !== true) && spec && spec.parent) {
        // Nested entry (Canvas lives under "More tools").
        const parentClick = selectors.clickToolMenuItem(doc, spec.parent);
        if (parentClick && parentClick.ok === true) {
          const submenu = await waitFor(job, function () {
            try {
              return !!selectors.findToolMenuItem(doc, tool);
            } catch (_) {
              return false;
            }
          }, {timeoutMs: 3000});
          if (submenu.ok) clicked = selectors.clickToolMenuItem(doc, tool);
        }
      }

      if (!clicked || clicked.ok !== true) {
        closeToolMenu(job, opened.button);
        return {
          ok: false,
          code: 'tool_unavailable',
          tool: tool,
          reason: clicked && clicked.reason ? clicked.reason : 'not_found'
        };
      }

      const verified = await waitFor(job, function () {
        try {
          return selectors.isToolActive(doc, tool);
        } catch (_) {
          return false;
        }
      }, {timeoutMs: TIMEOUTS.chipVerifyMs});
      // The chip is the authority; close any menu left open either way.
      try {
        if (selectors.toolMenuItems(doc).length) pressEscape(job);
      } catch (_) {
        // Ignore.
      }
      if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: tool};
      if (!verified.ok) {
        return {
          ok: false,
          code: 'tool_unavailable',
          tool: tool,
          reason: verified.reason === 'aborted' ? 'aborted' : 'not_verified'
        };
      }
      applied.push(tool);
    }
    return {ok: true, applied: applied};
  }

  // ---------------------------------------------------------------------------
  // Attachments
  // ---------------------------------------------------------------------------

  function readChips(job) {
    const attachments = getAttachmentsApi(job.env);
    const doc = getDocument(job.env);
    if (!attachments || !isFunction(attachments.readAttachmentChips) || !doc) return [];
    try {
      return attachments.readAttachmentChips(doc, {includeElements: false});
    } catch (_) {
      return [];
    }
  }

  function chipKey(chip) {
    if (!chip) return '';
    return [chip.label || '', chip.text || '', chip.filename || ''].join('|');
  }

  function decodeTextRecord(job, record) {
    const attachments = getAttachmentsApi(job.env);
    if (!attachments || !isFunction(attachments.base64ToBytes)) return null;
    if (typeof TextDecoder !== 'function') return null;
    const bytes = attachments.base64ToBytes(record.dataBase64);
    if (!bytes) return null;
    try {
      return new TextDecoder('utf-8', {fatal: false}).decode(bytes);
    } catch (_) {
      return null;
    }
  }

  function isTextLike(mime) {
    const value = String(mime || '').toLowerCase();
    if (value.indexOf('text/') === 0) return true;
    return /(?:json|xml|javascript|ecmascript|yaml|yml|csv|markdown|x-sh|x-python|x-rust|x-go)/.test(value);
  }

  function languageForMime(mime) {
    const value = String(mime || '').toLowerCase();
    if (value.indexOf('json') !== -1) return 'json';
    if (value.indexOf('xml') !== -1) return 'xml';
    if (value.indexOf('javascript') !== -1 || value.indexOf('ecmascript') !== -1) return 'js';
    if (value.indexOf('yaml') !== -1 || value.indexOf('yml') !== -1) return 'yaml';
    if (value.indexOf('csv') !== -1) return 'csv';
    if (value.indexOf('markdown') !== -1) return 'markdown';
    if (value.indexOf('python') !== -1) return 'python';
    if (value.indexOf('rust') !== -1) return 'rust';
    if (value.indexOf('go') !== -1) return 'go';
    if (value.indexOf('html') !== -1) return 'html';
    return '';
  }

  function buildPromptText(job) {
    const params = job.params;
    let text = firstString(params.prompt, params.message, params.text, params.content);
    // Caller-supplied context (prior attempts, constraints, file excerpts) is
    // part of the prompt material: append it clearly delimited instead of
    // silently dropping it.
    const context = typeof params.context === 'string' ? params.context : '';
    if (context.trim()) {
      text += '\n\n--- Additional context (provided by the caller) ---\n' + context + '\n--- End of additional context ---';
      uniquePush(job.flags, 'context_included');
    }
    if (params.inlineText === true && Array.isArray(job.files) && job.files.length) {
      const remaining = [];
      let appended = '';
      let budget = MAX_INLINE_CHARS;
      for (let index = 0; index < job.files.length; index += 1) {
        const record = job.files[index];
        if (!isTextLike(record.mime) || budget <= 0) {
          remaining.push(record);
          continue;
        }
        const decoded = decodeTextRecord(job, record);
        if (decoded === null) {
          remaining.push(record);
          continue;
        }
        const slice = decoded.slice(0, budget);
        budget -= slice.length;
        appended += '\n\n--- Attached file: ' + record.name + ' ---\n```' + languageForMime(record.mime) + '\n' + slice + '\n```';
      }
      job.files = remaining;
      if (appended) {
        text += appended;
        uniquePush(job.flags, 'text_inlined');
      }
    }
    return text;
  }

  async function attachFiles(job) {
    if (!Array.isArray(job.files) || job.files.length === 0) return true;
    const attachments = getAttachmentsApi(job.env);
    const doc = getDocument(job.env);
    if (!attachments || !isFunction(attachments.attachFilesFromBase64) || !doc) {
      finishError(job, 'attachment_unsupported', 'the attachments module is unavailable', {retryable: false});
      return false;
    }

    const before = readChips(job);
    const beforeKeys = new Set(before.map(chipKey));

    let attachResult = null;
    try {
      attachResult = attachments.attachFilesFromBase64(doc, job.files);
    } catch (_) {
      attachResult = {ok: false, error: 'attachment_rejected'};
    }

    if (!attachResult || attachResult.ok !== true) {
      const code = attachResult && attachResult.error ? String(attachResult.error) : 'unknown';
      if (code === 'main_world_required') {
        const main = await postMainRequest(
          job,
          'ATTACH_FILES',
          {files: job.files},
          'ATTACH_RESULT',
          TIMEOUTS.mainWorldMs
        );
        if (main.reason === 'aborted') return false;
        if (!main.ok) {
          if (main.reason === 'timeout') {
            finishError(job, 'attachment_rejected', 'the MAIN-world attachment hook did not answer', {
              retryable: true,
              detail: {reason: 'main_world_timeout'}
            });
            return false;
          }
          finishError(job, 'attachment_rejected', 'the MAIN-world attachment hook is unavailable', {
            retryable: false,
            detail: {reason: 'main_world_unavailable'}
          });
          return false;
        }
        if (!main.data || main.data.ok !== true) {
          const mainError = main.data && main.data.error ? String(main.data.error) : 'unknown';
          if (mainError === 'attachment_unsupported' || mainError === 'unsupported' || mainError === 'no_file_input') {
            finishError(job, 'attachment_unsupported', 'the page does not expose a usable file input', {retryable: false});
          } else {
            finishError(job, 'attachment_rejected', 'the MAIN-world hook rejected the files', {
              retryable: false,
              detail: {reason: mainError}
            });
          }
          return false;
        }
        uniquePush(job.flags, 'attachment_main_world');
      } else if (code === 'attachment_unsupported') {
        finishError(job, 'attachment_unsupported', 'the page does not expose a usable file input', {retryable: false});
        return false;
      } else {
        finishError(job, 'attachment_rejected', 'the files could not be attached', {
          retryable: false,
          detail: {reason: code}
        });
        return false;
      }
    }

    const verified = await waitFor(job, function () {
      const chips = readChips(job);
      for (let index = 0; index < chips.length; index += 1) {
        if (!beforeKeys.has(chipKey(chips[index]))) return true;
      }
      return false;
    }, {timeoutMs: TIMEOUTS.chipVerifyMs});

    if (!verified.ok) {
      if (verified.reason === 'aborted') return false;
      finishError(job, 'attachment_rejected', 'no attachment chip appeared after the upload', {retryable: false});
      return false;
    }
    emitState(job, 'preparing', 'attachments');
    return true;
  }

  // Attachment bytes are only needed until the files reach the composer (or
  // the MAIN-world hook answers). Dropping both references lets a long
  // generation run without holding base64 payloads in memory.
  function releaseAttachmentPayloads(job) {
    if (!job) return;
    job.files = [];
    if (isObject(job.params)) {
      try {
        delete job.params.files;
        delete job.params.attachments;
      } catch (_) {
        // Frozen params: the job reference is dropped at terminal anyway.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Insert, send once, confirm acceptance
  // ---------------------------------------------------------------------------

  function findUsableSendControl(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.findSendControls)) return null;
    let controls = [];
    try {
      controls = selectors.findSendControls(doc);
    } catch (_) {
      controls = [];
    }
    for (let index = 0; index < controls.length; index += 1) {
      const control = controls[index];
      if (isConnected(control) && !isDisabledControl(control)) return control;
    }
    return null;
  }

  function promptMatchesHost(host, promptText) {
    const hostText = collapseWhitespace(host && host.textContent ? host.textContent : '');
    const prompt = collapseWhitespace(promptText);
    if (!hostText || !prompt) return false;
    const probe = prompt.slice(0, Math.min(80, prompt.length));
    return hostText.indexOf(probe) !== -1;
  }

  async function confirmAcceptance(job, promptText) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    const baseline = job.baseline;
    const accepted = await waitFor(job, function () {
      if (!selectors || !doc) return false;
      if (isFunction(selectors.findStopButton) && safeFind(selectors.findStopButton, doc)) return {reason: 'stop'};
      if (isFunction(selectors.findByTurnBaseline) && baseline) {
        let byTurn = null;
        try {
          byTurn = selectors.findByTurnBaseline(doc, baseline);
        } catch (_) {
          byTurn = null;
        }
        if (byTurn) {
          if (Array.isArray(byTurn.newAssistantHosts) && byTurn.newAssistantHosts.length) return {reason: 'assistant'};
          if (Array.isArray(byTurn.newUserHosts)) {
            for (let index = 0; index < byTurn.newUserHosts.length; index += 1) {
              if (promptMatchesHost(byTurn.newUserHosts[index], promptText)) return {reason: 'user'};
            }
          }
        }
      }
      return false;
    }, {timeoutMs: TIMEOUTS.sendAcceptMs});

    if (!accepted.ok) {
      if (accepted.reason === 'aborted') return false;
      finishError(job, 'ambiguous_submit', 'no positive evidence that the prompt was accepted; not retrying', {
        retryable: false,
        detail: {
          stage: 'accept',
          baselineUserTurns: baseline && isFiniteNumber(baseline.userCount) ? baseline.userCount : null,
          baselineAssistantTurns: baseline && isFiniteNumber(baseline.assistantCount) ? baseline.assistantCount : null
        }
      });
      return false;
    }
    job.acceptedAt = nowOf(job.env);
    emitState(job, 'accepted', 'accept');
    return true;
  }

  async function insertAndSend(job, promptText) {
    const editorApi = getEditorApi(job.env);
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!editorApi || !isFunction(editorApi.insertPrompt)) {
      finishError(job, 'input_rejected', 'the editor module is unavailable', {retryable: false});
      return false;
    }
    if (!job.editorInfo || !job.editorInfo.el) {
      finishError(job, 'editor_not_found', 'no Gemini composer editor found', {retryable: true});
      return false;
    }

    let insertion = null;
    try {
      insertion = editorApi.insertPrompt(job.editorInfo.el, promptText, {allowOverwrite: false});
    } catch (_) {
      insertion = {ok: false, error: 'editor_threw'};
    }

    if (!insertion || insertion.ok !== true) {
      const editorError = insertion && insertion.error ? String(insertion.error) : 'unknown';
      if (editorError === 'main_world_required') {
        const main = await postMainRequest(
          job,
          'INSERT_PROMPT',
          {text: promptText},
          'INSERT_RESULT',
          Math.min(TIMEOUTS.mainWorldMs, 10000)
        );
        if (main.reason === 'aborted') return false;
        if (main.ok && main.data && main.data.ok === true) {
          insertion = {
            ok: true,
            method: main.data.method || 'main_world',
            readback: typeof main.data.readback === 'string' ? main.data.readback : ''
          };
          uniquePush(job.flags, 'insert_main_world');
        } else {
          const reason = main.ok
            ? (main.data && main.data.error ? String(main.data.error) : 'main_world_error')
            : main.reason === 'timeout'
              ? 'main_world_timeout'
              : 'main_world_unavailable';
          insertion = {ok: false, error: reason};
        }
      }
    }

    if (!insertion || insertion.ok !== true) {
      finishError(job, 'input_rejected', 'the prompt could not be typed into the composer', {
        retryable: false,
        detail: {editorError: insertion && insertion.error ? String(insertion.error) : 'unknown'}
      });
      return false;
    }

    let readback = null;
    if (isFunction(editorApi.verifyReadback)) {
      try {
        readback = editorApi.verifyReadback(job.editorInfo.el, promptText);
      } catch (_) {
        readback = null;
      }
    }
    if (!readback || readback.ok !== true) {
      finishError(job, 'input_rejected', 'composer readback did not match the prompt', {
        retryable: false,
        detail: {
          expectedChars: readback && isFiniteNumber(readback.expected?.length) ? readback.expected.length : promptText.length,
          readbackChars: readback && isFiniteNumber(readback.readback?.length) ? readback.readback.length : null
        }
      });
      return false;
    }

    emitState(job, 'submitting', 'insert');

    if (selectors && doc && isFunction(selectors.findStopButton) && safeFind(selectors.findStopButton, doc)) {
      const cleared = await waitFor(job, function () {
        return !safeFind(selectors.findStopButton, doc);
      }, {timeoutMs: TIMEOUTS.stopClearMs});
      if (!cleared.ok) {
        if (cleared.reason === 'aborted') return false;
        finishError(job, 'busy', 'a previous response is still generating in this tab', {retryable: true});
        return false;
      }
    }

    const send = await waitFor(job, function () {
      return findUsableSendControl(job) || false;
    }, {timeoutMs: TIMEOUTS.sendControlMs});
    if (!send.ok) {
      if (send.reason === 'aborted') return false;
      finishError(job, 'input_rejected', 'the send control did not become available', {
        retryable: true,
        detail: {stage: 'send'}
      });
      return false;
    }

    if (selectors && doc && isFunction(selectors.captureBaseline)) {
      try {
        job.baseline = selectors.captureBaseline(doc);
      } catch (_) {
        job.baseline = null;
      }
    }
    // Errors already on screen before this click are not this turn's errors.
    job.errorBaseline = collectErrorTexts(job);
    const planBeforeSend = selectors && doc && isFunction(selectors.findDeepResearchPlan)
      ? safeFind(selectors.findDeepResearchPlan, doc)
      : null;
    job.planBaselinePresent = !!(planBeforeSend && planBeforeSend.present === true);

    const clicked = isFunction(editorApi.clickSend)
      ? editorApi.clickSend(send.value)
      : clickElement(send.value);
    if (!clicked) {
      finishError(job, 'input_rejected', 'the send control could not be clicked', {retryable: false});
      return false;
    }
    emitState(job, 'submitted', 'send');
    return confirmAcceptance(job, promptText);
  }

  function collectErrorTexts(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.getErrorMessages)) return [];
    try {
      const hosts = selectors.getErrorMessages(doc);
      const out = [];
      for (let index = 0; index < hosts.length; index += 1) {
        const text = elementText(hosts[index], 600);
        if (text && out.indexOf(text) === -1) out.push(text);
      }
      return out;
    } catch (_) {
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // Conversation check
  // ---------------------------------------------------------------------------

  function checkConversation(job) {
    if (job.method !== 'gemini.reply') return true;
    const location = getLocation(job.env);
    const url = location && typeof location.href === 'string' ? location.href : '';
    const requested = typeof job.params.conversation_id === 'string' ? job.params.conversation_id : '';
    const current = conversationIdFromUrl(url);
    if (!requested) {
      if (current) return true;
      finishError(job, 'conversation_not_found', 'the current page is not a Gemini conversation', {retryable: false});
      return false;
    }
    if (!url || (current !== requested && url.indexOf('/app/' + requested) === -1)) {
      finishError(job, 'conversation_not_found', 'the requested conversation is not open in this tab', {
        retryable: false,
        detail: {currentConversationId: current}
      });
      return false;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // The turn job
  // ---------------------------------------------------------------------------

  async function runJob(job) {
    try {
      emitState(job, 'preparing', 'validate');
      const location = getLocation(job.env);
      if (!location || location.hostname !== 'gemini.google.com') {
        finishError(job, 'bad_request', 'not on gemini.google.com', {retryable: false, detail: {stage: 'location'}});
        return;
      }
      const selectors = getSelectors(job.env);
      const doc = getDocument(job.env);
      if (!selectors || !doc) {
        finishError(job, 'internal_error', 'the page DOM or selectors are unavailable', {retryable: false});
        return;
      }
      // Install the window channel and send INIT now, not only when a MAIN
      // fallback is needed: otherwise STREAM_* advisories are silently lost.
      ensureMainHandshake(job);
      if (isFunction(selectors.isSorryPage) && safeBoolean(selectors.isSorryPage, doc)) {
        finishError(job, 'captcha_required', 'Gemini is showing a CAPTCHA or unusual-traffic page', {retryable: true});
        return;
      }
      if (isFunction(selectors.isScheduledPage) && safeBoolean(selectors.isScheduledPage, doc)) {
        finishError(job, 'bad_request', 'the scheduled-tasks page is not driven', {retryable: false});
        return;
      }
      if (isFunction(selectors.getAuthPresence)) {
        let auth = null;
        try {
          auth = selectors.getAuthPresence(doc);
        } catch (_) {
          auth = null;
        }
        if (auth && auth.signIn && !auth.account) {
          finishError(job, 'login_required', 'sign in to Gemini in this tab first', {retryable: true});
          return;
        }
      }

      const surface = await resolveSurface(job);
      if (job.finished) return;
      if (!surface.ok) {
        if (surface.code === 'aborted') return;
        finishError(job, surface.code, surface.message, {retryable: surface.retryable, detail: {stage: 'surface'}});
        return;
      }
      job.surface = surface.surface;
      if (job.surface === 'task') uniquePush(job.flags, 'task_surface');
      if (isFunction(selectors.isTemporaryChat) && safeBoolean(selectors.isTemporaryChat, doc)) {
        uniquePush(job.flags, 'temporary_chat');
      }
      emitState(job, 'preparing', 'surface');

      const mode = await ensureMode(job, job.params.mode);
      if (job.finished) return;
      if (!mode.ok) {
        if (mode.reason === 'aborted') return;
        finishError(job, 'mode_unavailable', 'the requested mode could not be selected', {
          retryable: false,
          detail: {mode: collapseWhitespace(job.params.mode).slice(0, MAX_MODE_CHARS), reason: String(mode.reason || 'unavailable')}
        });
        return;
      }
      if (mode.selected) uniquePush(job.flags, 'mode_selected');

      const tools = await ensureTools(job, job.params.tools);
      if (job.finished) return;
      if (!tools.ok) {
        if (tools.aborted) return;
        if (tools.code === 'temporary_chat_requires_new_chat') {
          finishError(job, 'temporary_chat_requires_new_chat', 'Deep research is not available in Temporary Chat', {
            retryable: false,
            detail: {tool: tools.tool}
          });
          return;
        }
        finishError(job, 'tool_unavailable', 'the requested tool could not be enabled', {
          retryable: false,
          detail: {
            tool: typeof tools.tool === 'string' ? tools.tool.slice(0, MAX_TOOL_LABEL_CHARS) : null,
            reason: typeof tools.reason === 'string' ? tools.reason : 'unavailable',
            surface: job.surface
          }
        });
        return;
      }
      if (tools.applied && tools.applied.length) uniquePush(job.flags, 'tools_applied');

      const editor = await findEditorForJob(job);
      if (job.finished) return;
      if (!editor.ok) {
        if (editor.reason === 'aborted') return;
        finishError(job, 'editor_not_found', 'no Gemini composer editor found', {
          retryable: true,
          detail: {frontend: editor.frontend || null}
        });
        return;
      }
      job.editorInfo = editor;

      if (!checkConversation(job)) return;

      const promptText = buildPromptText(job);
      if (!promptText || !promptText.trim()) {
        finishError(job, 'bad_request', 'prompt is empty after preparation', {retryable: false});
        return;
      }

      if (!(await attachFiles(job))) return;
      if (job.finished) return;
      releaseAttachmentPayloads(job);

      if (!(await insertAndSend(job, promptText))) return;
      if (job.finished) return;

      await observeCompletion(job);
    } catch (_) {
      if (!job.finished) {
        finishError(job, 'internal_error', 'unexpected failure in the turn driver', {
          retryable: false,
          detail: {stage: job.stage || 'unknown'}
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Driver and message entry points
  // ---------------------------------------------------------------------------

  function createDriver(envOverrides) {
    const env = createEnv(envOverrides);
    const driver = {
      env: env,
      runtime: getRuntime(env),
      activeJob: null,
      getActiveJob() {
        return driver.activeJob;
      },
      handleMessage(message, sender, sendResponse) {
        return handleMessage(driver, message, sender, sendResponse);
      },
      startJob(message) {
        return startJob(driver, message);
      },
      cancel(jobId) {
        return cancelJob(driver, jobId);
      },
      ping() {
        return ping(driver);
      },
      dispose() {
        disposeDriver(driver);
      }
    };
    return driver;
  }

  function handleMessage(driver, message, sender, sendResponse) {
    void sender;
    if (!isObject(message) || typeof message.type !== 'string') return false;
    let reply = null;
    if (message.type === 'GA_RUN') reply = startJob(driver, message);
    else if (message.type === 'GA_CANCEL') reply = cancelJob(driver, message.jobId);
    else if (message.type === 'GA_PING') reply = ping(driver);
    else return false;
    if (isFunction(sendResponse)) {
      try {
        sendResponse(reply);
      } catch (_) {
        // The receiver may already be gone.
      }
      return false;
    }
    return reply;
  }

  function startJob(driver, message) {
    const validation = validateRunMessage(message);
    if (!validation.ok) return validation;
    const location = getLocation(driver.env);
    if (!location || location.hostname !== 'gemini.google.com') {
      return {ok: false, error: {code: 'bad_request', message: 'not on gemini.google.com', retryable: false}};
    }
    if (driver.activeJob && !driver.activeJob.finished) {
      return {
        ok: false,
        error: {
          code: 'busy',
          message: 'another job is already active in this tab',
          retryable: true,
          activeJobId: driver.activeJob.jobId
        }
      };
    }
    const job = createJob(message, driver.env, driver);
    driver.activeJob = job;
    // Run after the current task so the GA_RUN reply is delivered first.
    Promise.resolve()
      .then(function () {
        return runJob(job);
      })
      .catch(function () {
        if (!job.finished) {
          finishError(job, 'internal_error', 'unexpected failure in the turn driver', {retryable: false});
        }
      });
    return {ok: true, accepted: true};
  }

  function cancelJob(driver, jobId) {
    const job = driver.activeJob;
    if (!job || job.finished) return {ok: true, cancelled: false};
    if (typeof jobId === 'string' && jobId && job.jobId !== jobId) return {ok: true, cancelled: false};
    job.cancelled = true;
    try {
      const selectors = getSelectors(job.env);
      const doc = getDocument(job.env);
      if (selectors && doc && isFunction(selectors.findStopButton)) {
        const stop = safeFind(selectors.findStopButton, doc);
        // A JS click may not interrupt generation (live evidence); the job is
        // still marked cancelled and all late output is ignored.
        if (stop) clickElement(stop);
      }
    } catch (_) {
      // Cancellation must never throw.
    }
    finishCancelled(job);
    return {ok: true, cancelled: true};
  }

  function ping(driver) {
    const env = driver.env;
    const doc = getDocument(env);
    const selectors = getSelectors(env);
    const location = getLocation(env);
    let editorInfo = {kind: null, frontend: null};
    if (selectors && doc && isFunction(selectors.findEditorInfo)) {
      try {
        editorInfo = selectors.findEditorInfo(doc) || editorInfo;
      } catch (_) {
        editorInfo = {kind: null, frontend: null};
      }
    }
    let baseline = {userCount: 0, assistantCount: 0};
    if (selectors && doc && isFunction(selectors.captureBaseline)) {
      try {
        baseline = selectors.captureBaseline(doc) || baseline;
      } catch (_) {
        baseline = {userCount: 0, assistantCount: 0};
      }
    }
    const taskActive = selectors && doc && isFunction(selectors.isTaskSurfaceActive)
      ? safeBoolean(selectors.isTaskSurfaceActive, doc)
      : false;
    const taskToggle = selectors && doc && isFunction(selectors.findSurfaceToggle)
      ? !!safeFind(selectors.findSurfaceToggle, doc)
      : false;
    let surface = 'unknown';
    if (taskActive) surface = 'task';
    else if (editorInfo && editorInfo.el) surface = 'chat';
    const health = {
      url: location && typeof location.href === 'string' ? location.href : null,
      surface: surface,
      editorKind: editorInfo && editorInfo.kind ? editorInfo.kind : null,
      frontend: editorInfo && editorInfo.frontend ? editorInfo.frontend : null,
      taskAvailable: taskToggle,
      taskActive: taskActive,
      temporaryChat: !!(selectors && doc && isFunction(selectors.isTemporaryChat) && safeBoolean(selectors.isTemporaryChat, doc)),
      stopVisible: !!(selectors && doc && isFunction(selectors.findStopButton) && safeFind(selectors.findStopButton, doc)),
      baseline: {
        userTurns: isFiniteNumber(baseline.userCount) ? baseline.userCount : 0,
        assistantTurns: isFiniteNumber(baseline.assistantCount) ? baseline.assistantCount : 0,
        conversationId: conversationIdFromUrl(location && location.href)
      }
    };
    const job = driver.activeJob;
    if (job && !job.finished) {
      health.activeJobId = job.jobId;
      health.activeState = job.state;
    }
    return {ok: true, health: health};
  }

  function disposeDriver(driver) {
    if (!driver) return;
    const job = driver.activeJob;
    if (job && !job.finished) {
      job.cancelled = true;
      finishCancelled(job);
    }
    driver.activeJob = null;
  }

  function install(envOverrides) {
    const driver = createDriver(envOverrides);
    const runtime = driver.runtime;
    if (!runtime || !runtime.onMessage || !isFunction(runtime.onMessage.addListener)) {
      return {
        installed: false,
        driver: driver,
        dispose() {
          driver.dispose();
        }
      };
    }
    const listener = function (message, sender, sendResponse) {
      return driver.handleMessage(message, sender, sendResponse);
    };
    runtime.onMessage.addListener(listener);
    let disposed = false;
    return {
      installed: true,
      driver: driver,
      dispose() {
        if (disposed) return;
        disposed = true;
        try {
          runtime.onMessage.removeListener(listener);
        } catch (_) {
          // The runtime may already be gone.
        }
        driver.dispose();
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Public surface + auto-install
  // ---------------------------------------------------------------------------

  let autoController = null;

  const api = {
    VERSION: VERSION,
    CHANNEL: CHANNEL,
    METHODS: METHODS,
    TIMEOUTS: TIMEOUTS,
    ERROR_CODES: ERROR_CODES,
    createDriver: createDriver,
    install: install,
    getAutoDriver: function () {
      return autoController ? autoController.driver : null;
    },
    getAutoController: function () {
      return autoController;
    },
    requestedSurface: requestedSurface,
    classifyMethod: classifyMethod,
    conversationIdFromUrl: conversationIdFromUrl,
    normalizeBase64Records: normalizeBase64Records,
    makeStateEvent: makeStateEvent,
    makeErrorEvent: makeErrorEvent,
    makeResultEvent: makeResultEvent,
    readHealth: function (driver) {
      if (!driver || !isFunction(driver.ping)) return null;
      const reply = driver.ping();
      return reply && reply.ok ? reply.health : null;
    }
  };

  global.GeminiAdviceIsolated = api;

  try {
    if (getRuntimeFromGlobal()) autoController = install();
  } catch (_) {
    autoController = null;
  }
})(globalThis);
