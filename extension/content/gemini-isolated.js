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
 *   {type: "GA_APPROVE", jobId, intentId, action, approvalKind, surface,
 *    seqBase, deadlineAt?, maxAnswerBytes?}
 *     action: "approve" | "reject"
 *     Reattaches an observation session to an existing job without touching
 *     the composer: locate the pending plan / task approval control, click it
 *     at most once (or record alreadyRunning / startDisabled), reply, then
 *     observe on the same job id with seq continuing from seqBase.
 *     Immediate reply:
 *       {ok: true, accepted: true, clicked, alreadyRunning, startDisabled,
 *        host, rejected?}
 *       {ok: false, error: {code, message, retryable, activeJobId?}}
 *     Intent ids are deduped for the driver lifetime: a repeat never clicks
 *     again. A reject never clicks a start-like control.
 *
 *   {type: "GA_DETACH", jobId}
 *     Reply: {ok: true, detached: true|false}
 *     Stops a lingering observation without touching Gemini and without
 *     emitting a terminal event.
 *
 *   Media capture handshake (only when params.captureMedia was true):
 *   {type: "GA_MEDIA_PREPARE", jobId, deadlineMs, slots:[{i,url,kind,mime?,
 *      alt?,width?,height?,mode:"download"|"blob"|"skip"}]}
 *     -> {ok: true, token, deadlineAt, slots: [{i, mode}]} | {ok:false, error}
 *   {type: "GA_MEDIA_BLOB", token, i, mime, bytes, dataBase64}
 *     -> {ok: true, bytes, sha256?} | {ok: false, error}
 *   {type: "GA_MEDIA_WAIT", token, timeoutMs}
 *     -> {ok: true, media: [{i, ok, kind?, path?, mime?, width?, height?,
 *                            bytes?, sha256?} | {i, ok:false, flag}],
 *         flags: [string]}
 *   {type: "GA_MEDIA_RELEASE", token, cancel}
 *     -> {ok: true, cancelled?}
 *     Content only reads same-origin blob bytes and clicks Gemini's own
 *     download controls; it never reads cookies, tokens or account identity.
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
 *   captureMedia     boolean: opt in to materializing generated media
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
 * fingerprint for the settle window (250 ms visible / 3000 ms hidden defaults,
 * per-job override via params.settleMs / params.hiddenSettleMs).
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
  // surfaced as requires_action. Live 2026-12-20: the widget carries
  // style="--fuse-duration: 15000ms" and auto-starts without any click; the
  // grace covers the fuse plus a settle margin so we do not emit a premature
  // requires_action while Gemini is counting down. The default also covers a
  // fuse-less plan card.
  const PLAN_GRACE_MS = 18000;
  const PLAN_FUSE_MARGIN_MS = 8000;
  const PLAN_FUSE_MAX_GRACE_MS = 45000;
  // A reattached approval observation gets a longer window: the plan may still
  // be starting after the click, and the agent already decided once.
  const APPROVAL_START_GRACE_MS = 30000;

  const TOOL_ATTEMPTS = 2;
  const TOOL_TOTAL_MS = 40000;
  const TOOL_DEADLINE_RESERVE_MS = 15000;

  const MEDIA_MAX_SLOTS = 8;
  const MEDIA_BLOB_CAP_BYTES = Object.freeze({
    image: 8 * 1024 * 1024,
    video: 16 * 1024 * 1024,
    audio: 16 * 1024 * 1024
  });
  const MEDIA_MAX_PER_JOB_BYTES = 24 * 1024 * 1024;
  const MEDIA_TIMEOUT_MS = Object.freeze({
    image: 30000,
    video: 120000,
    audio: 60000,
    hard: 180000
  });
  const MEDIA_DEADLINE_MARGIN_MS = 5000;
  const MEDIA_MENU_WAIT_MS = 3000;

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
    toolMenuMs: 5000,
    toolSubmenuMs: 3000,
    toolVerifyMs: 10000,
    temporaryChatSettleMs: 1500,
    temporaryChatExitMs: 5000,
    temporaryChatFreshMs: 5000,
    mediaPrepareMs: 5000,
    mediaWaitSlackMs: 1000,
    settleBudgetMs: 10000,
    settleWindowMs: 250,
    hiddenSettleWindowMs: 3000,
    streamStallMs: 120000,
    chatHardMs: 180000,
    taskHardMs: 1800000
  });

  const SETTLE_LIMITS = Object.freeze({
    settleMs: Object.freeze({min: 50, max: 3000}),
    hiddenSettleMs: Object.freeze({min: 100, max: 5000})
  });

  function clampSettleMs(value, limits, fallback) {
    if (!isFiniteNumber(value)) return fallback;
    return Math.min(limits.max, Math.max(limits.min, Math.round(value)));
  }

  function resolveSettleSettings(params) {
    const source = isObject(params) ? params : {};
    const explicitForeground = isFiniteNumber(source.settleMs) ? source.settleMs : null;
    const explicitHidden = isFiniteNumber(source.hiddenSettleMs)
      ? source.hiddenSettleMs
      : (isFiniteNumber(source.hiddenSettleWindowMs) ? source.hiddenSettleWindowMs : null);
    const settleMs = clampSettleMs(explicitForeground, SETTLE_LIMITS.settleMs, TIMEOUTS.settleWindowMs);
    const hiddenFallbackRaw = explicitForeground !== null
      ? Math.max(settleMs, TIMEOUTS.hiddenSettleWindowMs)
      : TIMEOUTS.hiddenSettleWindowMs;
    const hiddenFallback = Math.min(
      SETTLE_LIMITS.hiddenSettleMs.max,
      Math.max(SETTLE_LIMITS.hiddenSettleMs.min, hiddenFallbackRaw)
    );
    const hiddenSettleMs = clampSettleMs(explicitHidden, SETTLE_LIMITS.hiddenSettleMs, hiddenFallback);
    return {settleMs: settleMs, hiddenSettleMs: hiddenSettleMs};
  }

  // Mutation batches arrive far faster than a full snapshot can be built while
  // the answer streams. Coalesce them in a trailing microtask (or a 0 ms
  // one-shot fallback timer) and use lightweight evidence until the turn looks
  // complete, so detection is immediate without per-mutation hashing.
  const MUTATION_COALESCE_MS = 0;

  const ERROR_CODES = Object.freeze([
    'bad_request',
    'busy',
    'login_required',
    'captcha_required',
    'conversation_not_found',
    'editor_not_found',
    'input_rejected',
    'task_unsupported',
    'approval_required',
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

  function textHash(text) {
    const value = typeof text === 'string' ? text : '';
    let h1 = 2166136261;
    let h2 = 2246822519;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      h1 ^= code;
      h1 = Math.imul(h1, 16777619);
      h2 ^= code;
      h2 = Math.imul(h2, 3266489917);
    }
    return (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16);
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

  // At-most-once click helper. Content scripts cannot mint a browser-trusted
  // user gesture; focus + native HTMLElement.click() is the best effort that
  // live Angular handlers accept. A dispatchEvent click fallback only runs when
  // the element lacks .click() (never in addition to it, so no double click).
  function clickElement(el) {
    if (!el) return false;
    if (isConnected(el) === false) return false;
    if (isDisabledControl(el)) return false;
    try {
      if (isFunction(el.focus)) el.focus();
    } catch (_) {
      // Focus is best effort only.
    }
    try {
      if (isFunction(el.click)) {
        el.click();
        return true;
      }
      if (isFunction(el.dispatchEvent)) {
        const doc = el.ownerDocument || null;
        const win = doc && doc.defaultView ? doc.defaultView : null;
        const MouseEvt = (win && win.MouseEvent) || global.MouseEvent;
        if (isFunction(MouseEvt)) {
          el.dispatchEvent(new MouseEvt('click', {bubbles: true, cancelable: true, view: win || null}));
          return true;
        }
      }
      return false;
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
    // Live Create image selects the /image surface and moves to /app/<id>
    // after send; accept an /image/<id> conversation route too if present.
    const match = /\/(?:app|image)\/([A-Za-z0-9_-]+)/.exec(value);
    return match ? match[1] : null;
  }

  function isImageSurfaceUrl(url) {
    const value = typeof url === 'string' ? url : url && typeof url.href === 'string' ? url.href : '';
    if (!value) return false;
    try {
      return /^\/image(?:\/|$)/i.test(new URL(value).pathname);
    } catch (_) {
      return false;
    }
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

  // Promise wrapper over runtime.sendMessage for request/response messages
  // (media capture handshake). One-shot timeout and abort, never polling.
  function requestRuntimeMessage(env, payload, options) {
    const opts = isObject(options) ? options : {};
    const timeoutMs = isFiniteNumber(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 5000;
    const signal = opts.signal || null;
    return new Promise(function (resolve) {
      const runtime = getRuntime(env);
      if (!runtime || !isFunction(runtime.sendMessage)) {
        resolve({ok: false, reason: 'unavailable'});
        return;
      }
      if (signal && signal.aborted) {
        resolve({ok: false, reason: 'aborted'});
        return;
      }
      let done = false;
      let timer = null;
      function onAbort() {
        settle({ok: false, reason: 'aborted'});
      }
      function settle(value) {
        if (done) return;
        done = true;
        if (timer !== null) clearTimer(env, timer);
        if (signal && isFunction(signal.removeEventListener)) signal.removeEventListener('abort', onAbort);
        resolve(value === undefined ? null : value);
      }
      if (signal && isFunction(signal.addEventListener)) signal.addEventListener('abort', onAbort);
      const timerFn = getTimer(env, 'setTimeout');
      if (timerFn) {
        timer = timerFn(function () {
          settle({ok: false, reason: 'timeout'});
        }, timeoutMs);
      }
      try {
        if (isPromiseStyleRuntime(env)) {
          // Firefox browser.* style: no callback argument.
          const maybePromise = runtime.sendMessage(payload);
          if (maybePromise && isFunction(maybePromise.then)) {
            maybePromise.then(
              function (response) { settle(response); },
              function () { settle({ok: false, reason: 'unavailable'}); }
            );
          } else {
            settle(maybePromise);
          }
        } else {
          const maybePromise = runtime.sendMessage(payload, function (response) {
            // Read lastError so Chrome does not log an unchecked error; a
            // missing receiver is a terminal "unavailable" for this request.
            const lastError = runtime.lastError;
            settle(lastError ? {ok: false, reason: 'unavailable'} : response);
          });
          if (maybePromise && isFunction(maybePromise.then)) {
            maybePromise.then(
              function (response) { settle(response); },
              function () { settle({ok: false, reason: 'unavailable'}); }
            );
          }
        }
      } catch (_) {
        settle({ok: false, reason: 'unavailable'});
      }
    });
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
    const settleSettings = resolveSettleSettings(params);
    return {
      jobId: message.jobId,
      method: message.method,
      params: params,
      settleMs: settleSettings.settleMs,
      hiddenSettleMs: settleSettings.hiddenSettleMs,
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
      planStartWasEnabled: false,
      planAutoStarted: false,
      planBaselinePresent: false,
      errorBaseline: [],
      flags: [],
      docListeners: [],
      requestEvaluate: null,
      // Reattached approval session (GA_APPROVE): same job id and sequence,
      // fresh baseline, no composer interaction.
      reattach: false,
      approval: null,
      deepResearchSeen: false,
      reportFingerprint: null,
      reportStableSince: null,
      terminalPending: false,
      insertStarted: false,
      captureMedia: false,
      toolVerified: Object.create(null),
      tempExitAttempted: false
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
    if (params.captureMedia !== undefined && params.captureMedia !== null && typeof params.captureMedia !== 'boolean') {
      return invalid('captureMedia must be a boolean');
    }
    if (params.settleMs !== undefined && params.settleMs !== null && !isFiniteNumber(params.settleMs)) {
      return invalid('settleMs must be milliseconds');
    }
    if (params.hiddenSettleMs !== undefined && params.hiddenSettleMs !== null && !isFiniteNumber(params.hiddenSettleMs)) {
      return invalid('hiddenSettleMs must be milliseconds');
    }
    if (
      params.hiddenSettleWindowMs !== undefined &&
      params.hiddenSettleWindowMs !== null &&
      !isFiniteNumber(params.hiddenSettleWindowMs)
    ) {
      return invalid('hiddenSettleWindowMs must be milliseconds');
    }
    const files = normalizeBase64Records(params.files, params.attachments);
    if (!files.ok) return invalid(files.message);
    return {ok: true};
  }

  function invalid(message) {
    return {ok: false, error: {code: 'bad_request', message: message, retryable: false}};
  }

  function labelIsDeepResearch(label, selectors) {
    const text = collapseWhitespace(typeof label === 'string' ? label : '');
    if (!text) return false;
    if (/^deep[\s-]*research$/i.test(text) || /\bdeep\s+research\b/i.test(text)) return true;
    if (selectors && isFunction(selectors.resolveToolSpec)) {
      try {
        const spec = selectors.resolveToolSpec(text);
        if (spec && spec.id === 'deep_research') return true;
      } catch (_) {
        // Fall back to the label match above.
      }
    }
    return false;
  }

  function toolListIncludesDeepResearch(tools, selectors) {
    if (!Array.isArray(tools)) return false;
    for (let index = 0; index < tools.length; index += 1) {
      if (labelIsDeepResearch(tools[index], selectors)) return true;
    }
    return false;
  }

  // A Deep Research chat job and a Task job both run on the long director/task
  // budget; an ordinary chat turn stays bounded by the 180 s chat ceiling.
  function usesLongCeiling(job) {
    if (!job) return false;
    if (job.surface === 'task') return true;
    if (
      job.approval &&
      (job.approval.kind === 'deep_research_plan' ||
        job.approval.kind === 'task_approval' ||
        job.approval.kind === 'task_parked')
    ) {
      return true;
    }
    if (job.deepResearchSeen === true) return true;
    const selectors = getSelectors(job.env);
    const params = job.params || {};
    return toolListIncludesDeepResearch(params.tools, selectors);
  }

  function approvalUsesLongCeiling(message, env) {
    if (!message || !isObject(message)) return false;
    if (message.surface === 'task') return true;
    const kind = typeof message.approvalKind === 'string' ? message.approvalKind : '';
    if (kind === 'deep_research_plan' || kind === 'task_approval' || kind === 'task_parked') return true;
    const selectors = env ? getSelectors(env) : null;
    if (toolListIncludesDeepResearch(message.tools, selectors)) return true;
    if (message.params && toolListIncludesDeepResearch(message.params.tools, selectors)) return true;
    return false;
  }

  function remainingHardMs(job) {
    const long = usesLongCeiling(job);
    const hard = long ? TIMEOUTS.taskHardMs : TIMEOUTS.chatHardMs;
    let deadline = job.startedAt + hard;
    const params = job.params || {};
    let requested = null;
    let relative = false;
    if (isFiniteNumber(params.deadlineAt)) requested = params.deadlineAt;
    else if (isFiniteNumber(params.deadlineMs)) {
      requested = job.startedAt + params.deadlineMs;
      relative = true;
    }
    if (requested !== null) {
      // A long-ceiling job must not be killed by an absolute deadline that is
      // simply the old short chat ceiling (<= start + 180 s). A caller deadline
      // beyond the chat ceiling, or an explicit relative deadline, still
      // shortens the budget as documented.
      const staleChatDeadline = long && !relative && requested <= job.startedAt + TIMEOUTS.chatHardMs;
      if (!staleChatDeadline) deadline = Math.min(deadline, requested);
    }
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
    for (let index = 0; index < list.length && out.length < 20; index += 1) {
      const item = list[index];
      if (!isObject(item)) continue;
      const kind = asString(item.kind) || 'media';
      const path = asString(item.path);
      const url = path ? '' : asString(item.url);
      if (!path && !url) continue;
      const key = kind + '|' + (path || url);
      if (seen.has(key)) continue;
      seen.add(key);
      // A captured entry is path metadata only: its remote URL is dropped.
      const entry = path ? {kind: kind, path: path} : {kind: kind, url: url};
      if (path) {
        if (typeof item.mime === 'string' && item.mime) entry.mime = item.mime.slice(0, 128);
        if (isFiniteNumber(item.width) && item.width > 0) entry.width = item.width;
        if (isFiniteNumber(item.height) && item.height > 0) entry.height = item.height;
        if (isFiniteNumber(item.bytes) && item.bytes >= 0) entry.bytes = Math.floor(item.bytes);
        if (typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256)) entry.sha256 = item.sha256;
      } else {
        if (typeof item.alt === 'string' && item.alt) entry.alt = item.alt;
        if (isFiniteNumber(item.width) && item.width > 0) entry.width = item.width;
        if (isFiniteNumber(item.height) && item.height > 0) entry.height = item.height;
        if (typeof item.mime === 'string' && item.mime) entry.mime = item.mime;
      }
      out.push(entry);
    }
    return out;
  }

  function extractFromSnapshot(job, snapshot) {
    const flags = [];
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    let host = snapshot && snapshot.host ? snapshot.host : null;
    // A Deep Research report can live in a Canvas-style immersive panel
    // instead of a normal assistant turn. When completion was decided on the
    // report, the report is the authoritative host even if an older turn exists.
    if ((!host || (snapshot && snapshot.reportPreferred === true)) && snapshot && snapshot.reportHost) {
      host = snapshot.reportHost;
    }
    if (!host && job.surface === 'task' && selectors && isFunction(selectors.getTaskReport) && doc) {
      try {
        host = selectors.getTaskReport(doc);
      } catch (_) {
        host = null;
      }
    }
    // If the report panel is the only visible thing after a page reload, use it
    // as extraction fallback for a research job even when no model-response
    // host exists.
    if (!host && snapshot && snapshot.reportHost) host = snapshot.reportHost;
    if (!host) return {answer: '', citations: [], media: [], mediaHandles: [], truncated: false, flags: flags};
    const reportHostSelected = !!(snapshot && snapshot.reportHost && host === snapshot.reportHost);

    const extract = getExtractApi(job.env);
    if (!extract || !isFunction(extract.extractAnswer)) {
      uniquePush(flags, 'extract_unavailable');
      return {
        answer: typeof host.textContent === 'string' ? host.textContent.trim() : '',
        citations: [],
        media: [],
        mediaHandles: [],
        truncated: false,
        flags: flags
      };
    }

    let result = null;
    try {
      const options = {};
      if (isFiniteNumber(job.params && job.params.maxAnswerBytes)) options.maxBytes = job.params.maxAnswerBytes;
      if (job.captureMedia) options.includeMediaHandles = true;
      // Deep Research report sources live inside the immersive panel as
      // browse-web-item-link / browse-chip-link anchors; scope the panel
      // explicitly (never a document-wide source scan).
      if (reportHostSelected) {
        options.includeSourcesPanel = true;
        options.sourcesHost = host;
      }
      result = extract.extractAnswer(host, Object.keys(options).length ? options : undefined);
    } catch (_) {
      result = null;
    }
    if (!result) {
      uniquePush(flags, 'extract_failed');
      return {answer: '', citations: [], media: [], mediaHandles: [], truncated: false, flags: flags};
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
      mediaHandles: job.captureMedia && Array.isArray(result.mediaHandles) ? result.mediaHandles : [],
      truncated: result.truncated === true,
      flags: flags
    };
  }

  // Terminal wrapper: extraction + media capture are asynchronous, but only
  // one terminal may ever start for a job.
  function beginTerminal(job) {
    if (!job || job.finished || job.terminalPending) return false;
    job.terminalPending = true;
    return true;
  }

  function endTerminal(job) {
    if (job) job.terminalPending = false;
  }

  async function finishComplete(job, snapshot) {
    if (!beginTerminal(job)) return;
    try {
      emitState(job, 'extracting', 'extract');
      const extracted = extractFromSnapshot(job, snapshot);
      if (job.captureMedia) {
        try {
          await captureGeneratedMedia(job, extracted);
        } catch (_) {
          uniquePush(job.flags, 'media_capture_failed');
        }
      }
      if (job.cancelled) {
        finishCancelled(job);
        return;
      }
      const flags = job.flags.slice();
      for (let index = 0; index < extracted.flags.length; index += 1) uniquePush(flags, extracted.flags[index]);
      if (extracted.truncated) uniquePush(flags, 'truncated');
      if (!job.mainAdvisory.events && !job.mainAdvisory.ready) uniquePush(flags, 'main_world_unavailable');
      if (job.mainAdvisory.events) uniquePush(flags, 'stream_advisory');
      // URL-only is honest only for entries that still lack a captured path.
      const hasUrlOnly = extracted.media.some(function (entry) { return !entry || !entry.path; });
      if (hasUrlOnly) uniquePush(flags, 'media_url_only');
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
    } catch (_) {
      if (!job.finished) {
        finishError(job, 'internal_error', 'unexpected failure extracting the answer', {retryable: false});
      }
    } finally {
      endTerminal(job);
    }
  }

  function finishPartial(job, snapshot, reason) {
    const extracted = extractFromSnapshot(job, snapshot);
    const flags = job.flags.slice();
    for (let index = 0; index < extracted.flags.length; index += 1) uniquePush(flags, extracted.flags[index]);
    uniquePush(flags, 'partial');
    if (reason) uniquePush(flags, reason);
    if (extracted.truncated) uniquePush(flags, 'truncated');
    if (extracted.media.some(function (entry) { return !entry || !entry.path; })) uniquePush(flags, 'media_url_only');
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
      if (extracted.media.some(function (entry) { return !entry || !entry.path; })) uniquePush(flags, 'media_url_only');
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

  function buildSnapshot(job, options) {
    const env = job.env;
    const doc = getDocument(env) || {};
    const selectors = getSelectors(env);
    const now = nowOf(env);
    const baseline = job.baseline;
    const full = !options || options.full !== false;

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
    if (full) {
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
    } else {
      // Lightweight evidence fingerprint: no text concatenation, no hashing.
      // Every mutation resets the settle anchor via lastMutationAt, and the
      // full fingerprint is computed once strong evidence appears.
      fingerprint = 'ga-light:' + answerText.length + ':' + (thoughtsLength || 0) + ':' +
        (mediaHost ? 1 : 0) + ':' + (footer ? 1 : 0) + ':' + (stoppedMarker ? 1 : 0) + ':' +
        (errorText ? 1 : 0);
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
    if (planPresent) job.deepResearchSeen = true;

    const reportHost = selectors && isFunction(selectors.getDeepResearchReport)
      ? safeFind(selectors.getDeepResearchReport, doc)
      : null;
    // Prefer the rendered report body container so toolbar labels and the
    // "Show thinking" scratchpad do not move the fingerprint or leak into
    // text. Fall back to the host itself for legacy/mock report nodes.
    let reportContent = reportHost;
    if (reportHost && isFunction(selectors.getDeepResearchReportContent)) {
      const content = safeFind(selectors.getDeepResearchReportContent, reportHost);
      if (content) reportContent = content;
    }
    const reportTextLenRaw = reportContent && typeof reportContent.textContent === 'string'
      ? reportContent.textContent.length
      : 0;
    let reportText = '';
    let reportTextCleaned = false;
    if (full && reportContent) {
      const extractApi = getExtractApi(job.env);
      if (extractApi && isFunction(extractApi.cleanedText)) {
        try {
          const cleaned = extractApi.cleanedText(reportContent);
          if (typeof cleaned === 'string') {
            reportText = cleaned;
            reportTextCleaned = true;
          }
        } catch (_) {
          reportTextCleaned = false;
        }
      }
      if (!reportTextCleaned) {
        // Legacy fallback only when the extraction helper is unavailable.
        reportText = typeof reportContent.textContent === 'string' ? reportContent.textContent : '';
      }
    }
    const reportTextLen = full && reportTextCleaned ? reportText.length : reportTextLenRaw;
    let reportFingerprint = null;
    if (full && reportContent) {
      // Hash the cleaned report body only: collapsed `thinking-panel`
      // scratchpads, toolbar labels and processing UI never move the
      // fingerprint or completion settle window.
      reportFingerprint = 'ga-report:' + reportText.length + ':' + textHash(reportText);
    }
    const reportState = selectors && isFunction(selectors.getDeepResearchReportState)
      ? safeFind(selectors.getDeepResearchReportState, doc)
      : null;
    const reportCompleted = !!(reportState && reportState.completed === true);
    const reportRunning = !!(reportState && reportState.running === true);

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
      taskResumeEnabled: !!(taskAttention && (taskAttention.resumeButton !== null && taskAttention.resumeButton !== undefined)),
      taskError: taskError || !!(taskAttention && taskAttention.error),
      planPresent: planPresent,
      planStartEnabled: !!(plan && plan.startEnabled === true),
      planFuseMs: plan && isFiniteNumber(plan.fuseDurationMs) ? plan.fuseDurationMs : 0,
      planText: plan && typeof plan.planText === 'string' ? plan.planText : '',
      planButton: plan && plan.startButton ? plan.startButton : null,
      planCancelButton: plan && plan.cancelButton ? plan.cancelButton : null,
      reportHost: reportHost,
      reportContent: reportContent,
      reportPresent: !!reportHost,
      reportTextLen: reportTextLen,
      reportFingerprint: reportFingerprint,
      reportCompleted: reportCompleted,
      reportRunning: reportRunning,
      lastMutationAt: job.lastMutationAt,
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

  function safeFind(fn, argument, extra) {
    try {
      if (arguments.length > 2) return fn(argument, extra);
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

  function createFallbackTracker(job) {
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
        if (isFiniteNumber(snapshot.lastMutationAt) && (fingerprintSince === null || snapshot.lastMutationAt > fingerprintSince)) {
          fingerprintSince = snapshot.lastMutationAt;
        }
        const windowMs = snapshot.hidden
          ? (job && isFiniteNumber(job.hiddenSettleMs) ? job.hiddenSettleMs : TIMEOUTS.hiddenSettleWindowMs)
          : (job && isFiniteNumber(job.settleMs) ? job.settleMs : TIMEOUTS.settleWindowMs);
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
    const researchLikely = job.surface === 'task' || job.deepResearchSeen === true || usesLongCeiling(job);
    const reportReady = researchLikely && snapshot.reportPresent && snapshot.reportTextLen > 0 && !snapshot.reportRunning;
    if (evaluation.complete) {
      // The Deep Research report is outside model-response; the short status
      // turn's footer can complete while the report panel holds the real
      // answer. Prefer the report whenever it is present and settled, and do
      // not finish on the short status while a processing card still runs.
      if (researchLikely && snapshot.reportPresent && snapshot.reportRunning) {
        // Keep observing the report.
      } else {
        if (reportReady) snapshot.reportPreferred = true;
        finishComplete(job, snapshot);
        return true;
      }
    }

    // Deep Research plan gate (ordinary chat UI). Live plan cards auto-start
    // from a --fuse-duration countdown (~15 s) without any click, so the grace
    // covers the fuse + margin before surfacing requires_action. A card that
    // starts (stop visible or text present) keeps running. A reattached
    // approval observation gets a longer grace: the click or the auto-start may
    // still be taking effect.
    if (snapshot.planPresent) {
      if (snapshot.stopVisible || snapshot.textLen > 0) {
        // Research started (auto-start or a human click): keep watching.
        job.planSeenAt = null;
      } else {
        if (!isFiniteNumber(job.planSeenAt)) job.planSeenAt = snapshot.now;
        // An enabled Start that later turns disabled is live auto-start
        // evidence (the fuse finished): keep observing even if stop/text have
        // not painted yet instead of surfacing requires_action mid-transition.
        if (snapshot.planStartEnabled) job.planStartWasEnabled = true;
        else if (job.planStartWasEnabled && job.reattach !== true) job.planAutoStarted = true;
        if (job.planAutoStarted) job.planSeenAt = null;
        const graceMs = planGraceMs(job, snapshot);
        if (
          !job.planAutoStarted &&
          job.reattach &&
          job.approval &&
          job.approval.action === 'approve' &&
          job.approval.clicked !== true &&
          snapshot.planStartEnabled &&
          snapshot.planButton
        ) {
          // The Start control became enabled during the grace window: click it
          // exactly once (the clicked flag is the guard).
          if (clickElement(snapshot.planButton)) {
            job.approval.clicked = true;
            job.approval.clickedAt = snapshot.now;
            uniquePush(job.flags, 'approval_clicked_late');
            job.planSeenAt = snapshot.now;
          }
        }
        if (!job.planAutoStarted && isFiniteNumber(job.planSeenAt) && snapshot.now - job.planSeenAt >= graceMs) {
          if (job.reattach && !snapshot.planStartEnabled) {
            // Auto-start is Gemini's prerogative: keep observing, never
            // re-surface every few seconds.
          } else {
            if (job.reattach) uniquePush(job.flags, 'approval_not_effective');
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
          startEnabled: snapshot.taskResumeEnabled === true,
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

    // Deep Research report fallback: a Canvas-style immersive panel is not a
    // normal assistant turn, so it has no footer/toolbar conjunction. It is
    // complete when it is present, nothing is running (no stop/progress and
    // the processing card is not still running), and its report-body
    // fingerprint has been stable over the settle window. When the processing
    // card exists, its `.completed` state is the positive completion marker.
    if (researchLikely && snapshot.reportPresent && !snapshot.stopVisible && !snapshot.progress &&
        !snapshot.reportRunning && snapshot.reportTextLen > 0) {
      if (job.reportFingerprint !== snapshot.reportFingerprint) {
        job.reportFingerprint = snapshot.reportFingerprint;
        job.reportStableSince = snapshot.now;
      } else if (isFiniteNumber(job.reportStableSince) && snapshot.now - job.reportStableSince >= settleWindowMs(job)) {
        snapshot.reportPreferred = true;
        finishComplete(job, snapshot);
        return true;
      }
    }
    return false;
  }

  function settleWindowMs(job) {
    const doc = getDocument(job.env);
    const hidden = !!(doc && doc.visibilityState === 'hidden');
    if (hidden) {
      return job && isFiniteNumber(job.hiddenSettleMs) ? job.hiddenSettleMs : TIMEOUTS.hiddenSettleWindowMs;
    }
    return job && isFiniteNumber(job.settleMs) ? job.settleMs : TIMEOUTS.settleWindowMs;
  }

  function planGraceMs(job, snapshot) {
    let grace = job && job.reattach ? APPROVAL_START_GRACE_MS : PLAN_GRACE_MS;
    const fuse = snapshot && isFiniteNumber(snapshot.planFuseMs) ? snapshot.planFuseMs : 0;
    if (fuse > 0) {
      grace = Math.max(grace, Math.min(PLAN_FUSE_MAX_GRACE_MS, fuse + PLAN_FUSE_MARGIN_MS));
    }
    return grace;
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

  // The report panel may be static (no more mutations), so its stability needs
  // a one-shot settle timer of its own.
  function shouldTrackReport(job, snapshot) {
    if (!snapshot || !snapshot.reportPresent) return false;
    if (job.surface !== 'task' && job.deepResearchSeen !== true && !usesLongCeiling(job)) return false;
    if (snapshot.stopVisible || snapshot.progress || snapshot.reportRunning) return false;
    return snapshot.reportTextLen > 0;
  }

  // Strong positive evidence means the expensive full snapshot (full-answer
  // fingerprint hash and cleaned report body) is worth building. During
  // active streaming only the lightweight snapshot runs, while stopped/error
  // markers stay terminal immediately.
  function needsFullSnapshot(job, snapshot) {
    if (!snapshot) return true;
    if (snapshot.stoppedMarker || snapshot.errorText) return false;
    if (snapshot.planPresent) return true;
    if (snapshot.stopVisible || snapshot.progress || snapshot.thinking || snapshot.taskRunning) return false;
    if (snapshot.footerComplete && snapshot.toolbarNonEmpty) return true;
    if (job.surface === 'task') return true;
    if (snapshot.reportPresent && !snapshot.reportRunning && snapshot.reportTextLen > 0) return true;
    return false;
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
      let batchPending = false;
      let settleTimer = null;
      let stallTimer = null;
      let hardTimer = null;
      let planTimer = null;
      let done = false;

      function clearBatchTimer() {
        batchPending = false;
        if (batchTimer === null) return;
        if (clearFn) clearFn(batchTimer);
        batchTimer = null;
      }

      function clearSettleTimer() {
        if (settleTimer === null) return;
        if (clearFn) clearFn(settleTimer);
        settleTimer = null;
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
      // window needs its own one-shot timer (never a repeating poll). The outer
      // planGraceMs(job, snapshot) covers the live --fuse-duration countdown.
      function armPlanCheck(delay) {
        if (!timerFn) return;
        clearPlanTimer();
        planTimer = timerFn(function () {
          planTimer = null;
          if (job.finished) {
            cleanup();
            return;
          }
          const outcome = evaluateNow(true);
          if (handle(outcome.snapshot, outcome.evaluation)) return;
          if (outcome.snapshot.planPresent && isFiniteNumber(job.planSeenAt)) {
            const grace = planGraceMs(job, outcome.snapshot);
            const elapsed = outcome.snapshot.now - job.planSeenAt;
            // After the grace expired the observation is mutation-driven; a
            // re-armed 200 ms timer would be a poll loop.
            if (elapsed < grace) armPlanCheck(Math.max(200, grace - elapsed));
          }
        }, Math.max(200, isFiniteNumber(delay) ? delay : planGraceMs(job, null)));
      }

      function evaluateNow(forceFull) {
        let snapshot = buildSnapshot(job, {full: forceFull === true});
        if (forceFull !== true && needsFullSnapshot(job, snapshot)) {
          snapshot = buildSnapshot(job, {full: true});
        }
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
        // One final full evaluation after the quiet window: fingerprint hash
        // and report cleanup happen here, not on every streaming mutation.
        const outcome = evaluateNow(true);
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
        if (outcome.snapshot.planPresent) armPlanCheck(planGraceMs(job, outcome.snapshot));
        else clearPlanTimer();
        if (shouldTrackReport(job, outcome.snapshot)) armSettle(settleWindowMs(job));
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
        // Any mutation restarts the quiet window; re-arm only on strong
        // evidence so streaming does not accumulate a stray settle timer.
        clearSettleTimer();
        const outcome = evaluateNow(false);
        if (handle(outcome.snapshot, outcome.evaluation)) return;
        trackSettleBudget(outcome.snapshot);
        const strongFooter = outcome.snapshot.footerComplete &&
          outcome.snapshot.toolbarNonEmpty &&
          !outcome.snapshot.stopVisible &&
          !outcome.snapshot.progress &&
          !outcome.snapshot.thinking;
        if (strongFooter) {
          if (job.settlingSince === null || job.settlingSince === undefined) {
            job.settlingSince = outcome.snapshot.now;
          } else if (outcome.snapshot.now - job.settlingSince > TIMEOUTS.settleBudgetMs) {
            finishTimeout(job);
            cleanup();
            return;
          }
          armSettle(settleWindowMs(job));
        } else if (outcome.evaluation.state !== 'settling' || !outcome.snapshot.footerComplete) {
          job.settlingSince = null;
        }
        if (outcome.snapshot.planPresent) armPlanCheck(planGraceMs(job, outcome.snapshot));
        else clearPlanTimer();
        if (shouldTrackReport(job, outcome.snapshot)) armSettle(settleWindowMs(job));
      }

      // One-shot trailing coalescing: a burst of mutations in the same task
      // schedules exactly one evaluation in a microtask (0 ms fallback timer).
      // A terminal outcome cancels the pending evaluation in cleanup().
      function scheduleMutations() {
        if (done || batchPending) return;
        batchPending = true;
        const run = function () {
          if (!batchPending || done) return;
          batchPending = false;
          batchTimer = null;
          onMutations();
        };
        if (typeof global.queueMicrotask === 'function') {
          global.queueMicrotask(run);
          return;
        }
        if (!timerFn) {
          batchPending = false;
          onMutations();
          return;
        }
        batchTimer = timerFn(run, MUTATION_COALESCE_MS);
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

      const initial = evaluateNow(true);
      if (handle(initial.snapshot, initial.evaluation)) return;
      if (
        initial.evaluation.state === 'settling' &&
        initial.snapshot.footerComplete &&
        initial.snapshot.toolbarNonEmpty &&
        !initial.snapshot.stopVisible &&
        !initial.snapshot.progress &&
        !initial.snapshot.thinking
      ) {
        armSettle(settleWindowMs(job));
      }
      if (initial.snapshot.planPresent) armPlanCheck(planGraceMs(job, initial.snapshot));
      if (shouldTrackReport(job, initial.snapshot)) armSettle(settleWindowMs(job));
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
    const settleSettings = resolveSettleSettings(job.params);
    if (!isFiniteNumber(job.settleMs)) job.settleMs = settleSettings.settleMs;
    if (!isFiniteNumber(job.hiddenSettleMs)) job.hiddenSettleMs = settleSettings.hiddenSettleMs;
    if (completion && isFunction(completion.createTurnTracker)) {
      job.tracker = completion.createTurnTracker({
        baseline: {assistantCount: baselineAssistantCount},
        hidden: !!(doc && doc.visibilityState === 'hidden'),
        settleMs: job.settleMs,
        hiddenSettleMs: job.hiddenSettleMs
      });
    } else {
      job.tracker = createFallbackTracker(job);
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
        // The no-toggle heuristic is also true while a normal new chat is
        // still rendering. Wait once, bounded, for the toggle/indicator to
        // prove the page normal before trusting the guess.
        let temporaryConfirmed = true;
        if (isFunction(selectors.temporaryChatEvidence) && selectors.temporaryChatEvidence(doc) === 'heuristic') {
          const settled = await waitFor(job, function () {
            const next = selectors.temporaryChatEvidence(doc);
            return next === 'none' || next === 'explicit' || next === 'url' ? next : false;
          }, {timeoutMs: TIMEOUTS.temporaryChatSettleMs});
          if (settled.ok && settled.value === 'none') temporaryConfirmed = false;
        }
        if (temporaryConfirmed) {
          return {
            ok: false,
            code: 'temporary_chat_requires_new_chat',
            message: 'Task mode is not available in Temporary Chat',
            retryable: false
          };
        }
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

  function toolBudgetMs(job) {
    return Math.max(0, Math.min(TOOL_TOTAL_MS, remainingHardMs(job) - TOOL_DEADLINE_RESERVE_MS));
  }

  function ariaExpanded(el) {
    return getAttribute(el, 'aria-expanded') === 'true';
  }

  function strictToolMenuItems(selectors, doc) {
    if (!selectors || !doc || !isFunction(selectors.toolMenuItems)) return [];
    try {
      return selectors.toolMenuItems(doc) || [];
    } catch (_) {
      return [];
    }
  }

  async function waitForToolMenuClosed(job, timeoutMs) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    await waitFor(job, function () {
      return strictToolMenuItems(selectors, doc).length === 0;
    }, {timeoutMs: Math.max(200, timeoutMs)});
  }

  // Evidence-based open: wait for the button, click at most twice, accept a
  // strict tool-menu overlay or aria-expanded as proof, Escape between tries.
  async function openToolMenu(job, budgetMs) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.toolMenuButton) || !isFunction(selectors.toolMenuItems)) {
      return {ok: false, reason: 'selector_unavailable'};
    }
    let budget = isFiniteNumber(budgetMs) ? Math.max(0, budgetMs) : toolBudgetMs(job);

    // A stale overlay (mode menu, previous tool menu) would make the first
    // click close it instead of opening the tool menu.
    let openItems = [];
    try {
      openItems = selectors.toolMenuItems(doc, {diagnostic: true}) || [];
    } catch (_) {
      openItems = [];
    }
    if (openItems.length > 0) {
      pressEscape(job);
      await waitForToolMenuClosed(job, Math.min(1000, budget));
    }

    const buttonWait = await waitFor(job, function () {
      return safeFind(selectors.toolMenuButton, doc) || false;
    }, {timeoutMs: Math.min(TIMEOUTS.toolMenuMs, budget)});
    if (!buttonWait.ok) {
      return {ok: false, reason: buttonWait.reason === 'aborted' ? 'aborted' : 'menu_button_missing'};
    }
    const button = buttonWait.value;
    budget = Math.max(0, budget - TIMEOUTS.toolMenuMs);

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (job.finished || job.signal.aborted) return {ok: false, reason: 'aborted'};
      if (budget <= 500) return {ok: false, reason: 'deadline'};
      if (!clickElement(button)) return {ok: false, reason: 'menu_button_unclickable'};
      const opened = await waitFor(job, function () {
        return strictToolMenuItems(selectors, doc).length > 0 || ariaExpanded(button);
      }, {timeoutMs: Math.min(TIMEOUTS.toolMenuMs, budget)});
      if (opened.ok) return {ok: true, button: button};
      if (opened.reason === 'aborted') return {ok: false, reason: 'aborted'};
      pressEscape(job);
      await waitForToolMenuClosed(job, Math.min(1000, budget));
      budget = Math.max(0, budget - TIMEOUTS.toolMenuMs);
    }
    return {ok: false, reason: 'menu_not_found'};
  }

  async function closeToolMenu(job, button) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) return;
    if (strictToolMenuItems(selectors, doc).length === 0) return;
    // Only click the toggle when it says it is open; otherwise a click could
    // reopen the menu. Escape is the safe close.
    if (button && isConnected(button) && ariaExpanded(button)) clickElement(button);
    else pressEscape(job);
    await waitForToolMenuClosed(job, 1000);
    if (strictToolMenuItems(selectors, doc).length > 0) pressEscape(job);
  }

  // Parent-menu labels to try when a tool is not present at top level. Live
  // 2026-12-20: Deep research is nested under More tools; Canvas is top-level
  // but the older mock/UI nested it, so both specs keep a secondary fallback.
  function toolParentLabels(spec) {
    const labels = [];
    if (!spec) return labels;
    if (typeof spec.parent === 'string' && spec.parent.trim()) labels.push(spec.parent);
    if (typeof spec.nestedParent === 'string' && spec.nestedParent.trim()) {
      const nested = spec.nestedParent.trim();
      if (labels.indexOf(nested) === -1) labels.push(nested);
    }
    return labels;
  }

  // Open a nested tool submenu by clicking its parent row (bounded retry for
  // live Angular menus whose first click can only focus/expand after a tick),
  // then wait until the target item resolves inside the nested [role=menu].
  async function openToolParentFor(job, selectors, doc, tool, spec, remainingFn) {
    const labels = toolParentLabels(spec);
    if (!labels.length || !isFunction(selectors.resolveToolMenuItem) || !isFunction(selectors.clickToolMenuItem)) {
      return {ok: false, reason: 'submenu_not_found'};
    }
    for (let index = 0; index < labels.length; index += 1) {
      const label = labels[index];
      let parent = selectors.resolveToolMenuItem(doc, label);
      if (!parent || parent.status !== 'ok') continue;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (job.finished || job.signal.aborted) return {ok: false, aborted: true, reason: 'aborted'};
        const clickedParent = selectors.clickToolMenuItem(doc, label);
        if (!clickedParent || clickedParent.ok !== true) break;
        const appeared = await waitFor(job, function () {
          const current = selectors.resolveToolMenuItem(doc, tool);
          return !!(current && current.status === 'ok');
        }, {timeoutMs: Math.min(TIMEOUTS.toolSubmenuMs, Math.max(200, remainingFn()))});
        if (appeared.ok) return {ok: true, parent: label};
        if (appeared.reason === 'aborted') return {ok: false, aborted: true, reason: 'aborted'};
        // Re-resolve the parent before the one retry: Angular may re-render
        // the row while opening the submenu.
        parent = selectors.resolveToolMenuItem(doc, label);
        if (!parent || parent.status !== 'ok') break;
      }
    }
    return {ok: false, reason: 'submenu_not_found'};
  }

  // One tool, at most two clicks. A second click is only allowed after a fresh
  // menu read proves the item is OFF; an unreadable state fails closed.
  async function activateTool(job, tool, budgetMs) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) return {ok: false, reason: 'selector_unavailable'};
    const spec = isFunction(selectors.resolveToolSpec) ? selectors.resolveToolSpec(tool) : null;
    const deadlineAt = nowOf(job.env) + (isFiniteNumber(budgetMs) ? Math.max(0, budgetMs) : toolBudgetMs(job));
    const remaining = function () {
      return Math.max(0, deadlineAt - nowOf(job.env));
    };

    for (let attempt = 1; attempt <= TOOL_ATTEMPTS; attempt += 1) {
      if (job.finished || job.signal.aborted) return {ok: false, aborted: true};
      if (remaining() <= 500) return {ok: false, reason: 'deadline'};
      if (isFunction(selectors.isToolActive)) {
        try {
          if (selectors.isToolActive(doc, tool)) {
            job.toolVerified[tool] = 'chip';
            return {ok: true, via: 'chip'};
          }
        } catch (_) {
          // Fall through to the menu.
        }
      }

      const opened = await openToolMenu(job, Math.min(remaining(), TIMEOUTS.toolMenuMs * 2));
      if (!opened.ok) return {ok: false, reason: opened.reason};
      if (attempt > 1) uniquePush(job.flags, 'tool_retried');

      // Already on? The checked state is positive evidence, never a guess.
      const before = isFunction(selectors.toolMenuItemState)
        ? selectors.toolMenuItemState(doc, tool)
        : {found: false, checked: false};
      if (before.found && before.checked) {
        await closeToolMenu(job, opened.button);
        job.toolVerified[tool] = 'checked';
        return {ok: true, via: 'checked'};
      }

      let resolved = isFunction(selectors.resolveToolMenuItem)
        ? selectors.resolveToolMenuItem(doc, tool)
        : {status: 'missing', item: null};
      // Nested entry (live Deep research under "More tools"; legacy Canvas
      // under "More tools"). Top-level resolution above wins when present.
      if (resolved.status !== 'ok' && spec) {
        const parentLabels = toolParentLabels(spec);
        if (parentLabels.length) {
          const nested = await openToolParentFor(job, selectors, doc, tool, spec, remaining);
          if (!nested.ok) {
            await closeToolMenu(job, opened.button);
            if (nested.aborted || job.finished || job.signal.aborted) return {ok: false, aborted: true};
            return {ok: false, reason: nested.reason || 'submenu_not_found'};
          }
          // The target may already be checked inside the submenu: click only
          // after reading a positive unchecked state.
          const nestedState = isFunction(selectors.toolMenuItemState)
            ? selectors.toolMenuItemState(doc, tool)
            : {found: false, checked: false};
          if (nestedState.found && nestedState.checked) {
            await closeToolMenu(job, opened.button);
            job.toolVerified[tool] = 'checked';
            return {ok: true, via: 'checked'};
          }
          resolved = isFunction(selectors.resolveToolMenuItem)
            ? selectors.resolveToolMenuItem(doc, tool)
            : {status: 'missing', item: null};
        }
      }
      if (resolved.status !== 'ok') {
        await closeToolMenu(job, opened.button);
        return {
          ok: false,
          reason: resolved.status === 'disabled' ? 'item_disabled' : resolved.status === 'upsell' ? 'item_upsell' : 'item_not_found'
        };
      }

      const clicked = isFunction(selectors.clickToolMenuItem)
        ? selectors.clickToolMenuItem(doc, tool)
        : {ok: false, reason: 'click_failed'};
      if (!clicked || clicked.ok !== true) {
        await closeToolMenu(job, opened.button);
        return {ok: false, reason: (clicked && clicked.reason) || 'click_failed'};
      }

      // Close the overlay first: the chip may only render once it closes.
      await waitForToolMenuClosed(job, Math.min(2000, remaining()));
      if (strictToolMenuItems(selectors, doc).length > 0) pressEscape(job);

      const verified = await waitFor(job, function () {
        try {
          return selectors.isToolActive(doc, tool);
        } catch (_) {
          return false;
        }
      }, {timeoutMs: Math.min(TIMEOUTS.toolVerifyMs, remaining())});
      if (verified.ok) {
        job.toolVerified[tool] = 'chip';
        return {ok: true, via: 'chip'};
      }
      if (verified.reason === 'aborted') return {ok: false, aborted: true};
      if (remaining() <= 500) return {ok: false, reason: 'deadline'};

      // Safe retry gate: reopen and read the state. Only a positively
      // unchecked item may be clicked again; checked means the chip was late.
      const reopened = await openToolMenu(job, Math.min(remaining(), TIMEOUTS.toolMenuMs * 2));
      if (!reopened.ok) return {ok: false, reason: 'not_verified'};
      const after = isFunction(selectors.toolMenuItemState)
        ? selectors.toolMenuItemState(doc, tool)
        : {found: false, checked: false};
      await closeToolMenu(job, reopened.button);
      if (after.found && after.checked) {
        job.toolVerified[tool] = 'checked';
        return {ok: true, via: 'checked'};
      }
      if (!(after.found && !after.checked)) return {ok: false, reason: 'not_verified'};
    }
    return {ok: false, reason: 'not_verified'};
  }

  async function settleTemporaryEvidence(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) return 'none';
    const read = function () {
      if (isFunction(selectors.temporaryChatEvidence)) return selectors.temporaryChatEvidence(doc);
      return isFunction(selectors.isTemporaryChat) && safeBoolean(selectors.isTemporaryChat, doc) ? 'heuristic' : 'none';
    };
    const evidence = read();
    if (evidence !== 'heuristic') return evidence;
    // The toggle may render shortly after the composer: give the page one
    // bounded chance to prove it is a normal chat before trusting the guess.
    const settled = await waitFor(job, function () {
      const next = read();
      return next !== 'heuristic' ? next : false;
    }, {timeoutMs: TIMEOUTS.temporaryChatSettleMs});
    return settled.ok ? settled.value : 'heuristic';
  }

  function countVisibleHosts(getter, doc, selectors) {
    if (!isFunction(getter)) return 0;
    let list = [];
    try {
      list = getter(doc) || [];
    } catch (_) {
      return 0;
    }
    let count = 0;
    for (let index = 0; index < list.length; index += 1) {
      const el = list[index];
      const visible = selectors && isFunction(selectors.isVisible) ? selectors.isVisible(el) : true;
      if (visible) count += 1;
    }
    return count;
  }

  function conversationSnapshot(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    const location = getLocation(job.env);
    return {
      conversationId: conversationIdFromUrl(location && location.href),
      userTurns: countVisibleHosts(selectors && selectors.getUserQueryHosts, doc, selectors),
      assistantTurns: countVisibleHosts(selectors && selectors.getAssistantResponseHosts, doc, selectors)
    };
  }

  function readEditorTextLength(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc || !isFunction(selectors.findEditorInfo)) return null;
    try {
      const info = selectors.findEditorInfo(doc);
      if (!info || !info.el) return null;
      const text = typeof info.el.textContent === 'string' ? info.el.textContent : '';
      return text.trim().length;
    } catch (_) {
      return null;
    }
  }

  function isFreshNormalConversation(job, before) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) return false;
    const evidence = isFunction(selectors.temporaryChatEvidence) ? selectors.temporaryChatEvidence(doc) : 'none';
    if (evidence === 'explicit' || evidence === 'url') return false;
    const buttons = isFunction(selectors.getSurfaceButtons) ? selectors.getSurfaceButtons(doc) : {chat: null, task: null};
    const normalToggle = isFunction(selectors.findTemporaryChatOnControl)
      ? safeFind(selectors.findTemporaryChatOnControl, doc)
      : null;
    if (evidence === 'heuristic') {
      // The heuristic cannot distinguish Temporary Chat from a normal chat
      // still rendering: require positive normal evidence (surface toggle or
      // the visible "Turn on temporary chat" control).
      if (!(buttons.chat || buttons.task || normalToggle)) return false;
    }
    const location = getLocation(job.env);
    const path = location && typeof location.pathname === 'string' ? location.pathname : '';
    const after = conversationSnapshot(job);
    const idChanged = !!(after.conversationId && after.conversationId !== (before && before.conversationId));
    if (!(path === '/app' || path === '/app/' || idChanged)) return false;
    // Positive normal evidence on the live /app route: no temporary class or
    // indicator (checked above) AND the normal toggle / surface controls are
    // present, with an empty composer and zero turns.
    if ((path === '/app' || path === '/app/') && !(buttons.chat || buttons.task || normalToggle) && idChanged !== true) {
      return false;
    }
    const editorLength = readEditorTextLength(job);
    if (editorLength === null || editorLength > 0) return false;
    return after.userTurns === 0 && after.assistantTurns === 0;
  }

  // New chat first: it discards the temporary conversation instead of saving
  // it. Only then an explicit exit/toggle. Guards: never for replies, never
  // after insertion started, never with a non-empty composer.
  async function exitTemporaryChat(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) return {ok: false, reason: 'unavailable'};
    if (job.method !== 'gemini.ask' || (job.params && job.params.conversation_id)) return {ok: false, reason: 'reply_not_allowed'};
    if (job.insertStarted === true) return {ok: false, reason: 'insert_started'};
    const editorLength = readEditorTextLength(job);
    if (editorLength !== null && editorLength > 0) return {ok: false, reason: 'editor_not_empty'};

    const before = conversationSnapshot(job);
    const tried = new Set();
    for (let round = 0; round < 2; round += 1) {
      if (job.finished || job.signal.aborted) return {ok: false, reason: 'aborted'};
      let strategy = null;
      let control = null;
      if (!tried.has('new_chat')) {
        // Live New chat is `<a aria-label="New chat" href="/app">`. Allow that
        // safe same-origin /app anchor only when the composer is verified empty
        // (the job is gemini.ask, no conversation_id, insertion not started).
        const allowAnchor = readEditorTextLength(job) === 0 && !(job.params && job.params.conversation_id);
        const findOptions = allowAnchor ? {allowSafeNewChatAnchor: true} : undefined;
        control = isFunction(selectors.findNewChatControl) ? safeFind(selectors.findNewChatControl, doc, findOptions) : null;
        if (control) {
          tried.add('new_chat');
          strategy = 'new_chat';
        }
      }
      if (!control && !tried.has('toggle_off')) {
        control = isFunction(selectors.findTemporaryChatExit) ? safeFind(selectors.findTemporaryChatExit, doc) : null;
        if (control) {
          tried.add('toggle_off');
          strategy = 'toggle';
        }
      }
      if (!control) return {ok: false, reason: tried.size ? 'not_fresh' : 'exit_not_found'};
      const tag = typeof control.tagName === 'string' ? control.tagName.toLowerCase() : '';
      if (tag === 'a') {
        // Re-check the empty-composer guard immediately before clicking the
        // navigable New chat anchor.
        const lengthNow = readEditorTextLength(job);
        if (lengthNow === null || lengthNow > 0) return {ok: false, reason: 'editor_not_empty'};
      }
      if (!clickElement(control)) return {ok: false, reason: 'exit_failed'};
      const fresh = await waitFor(job, function () {
        return isFreshNormalConversation(job, before);
      }, {timeoutMs: Math.min(TIMEOUTS.temporaryChatExitMs, Math.max(500, remainingHardMs(job) - 1000))});
      if (fresh.ok) return {ok: true, strategy: strategy};
      if (fresh.reason === 'aborted') return {ok: false, reason: 'aborted'};
      // Still temporary (or not provably normal): re-find controls and retry.
    }
    const evidence = isFunction(selectors.temporaryChatEvidence) ? selectors.temporaryChatEvidence(doc) : 'none';
    return {ok: false, reason: evidence === 'explicit' || evidence === 'url' ? 'still_temporary' : 'not_fresh'};
  }

  async function exitTemporaryChatForTools(job, tools) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    const wanted = normalizeToolList(tools);
    if (!wanted.length || !selectors || !doc) return {ok: true, exited: false};
    const needsNormal = wanted.filter(function (tool) {
      return isFunction(selectors.toolRequiresNewChat) && selectors.toolRequiresNewChat(tool);
    });
    if (!needsNormal.length) return {ok: true, exited: false};
    const evidence = await settleTemporaryEvidence(job);
    if (evidence !== 'none') uniquePush(job.flags, 'temporary_chat');
    if (evidence === 'none') return {ok: true, exited: false};
    if (job.method === 'gemini.reply' || (job.params && job.params.conversation_id)) {
      return {ok: false, code: 'temporary_chat_requires_new_chat', tool: needsNormal[0], reason: 'reply_not_allowed'};
    }
    const exit = await exitTemporaryChat(job);
    if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: needsNormal[0]};
    if (!exit.ok) {
      uniquePush(job.flags, 'temporary_chat_exit_failed');
      return {ok: false, code: 'temporary_chat_requires_new_chat', tool: needsNormal[0], reason: exit.reason || 'exit_failed'};
    }
    uniquePush(job.flags, 'temporary_chat_exited');
    uniquePush(job.flags, 'temporary_chat_exit_' + exit.strategy);
    job.tempExitAttempted = true;
    return {ok: true, exited: true, evidence: 'none'};
  }

  async function verifyToolsFresh(job, wanted) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (!selectors || !doc) return {ok: false, tool: wanted[0] || null, reason: 'selector_unavailable'};
    const missing = [];
    for (let index = 0; index < wanted.length; index += 1) {
      const tool = wanted[index];
      let active = false;
      try {
        active = isFunction(selectors.isToolActive) && selectors.isToolActive(doc, tool) === true;
      } catch (_) {
        active = false;
      }
      if (!active) missing.push(tool);
    }
    if (!missing.length) return {ok: true};
    if (toolBudgetMs(job) < 500) return {ok: false, tool: missing[0], reason: 'not_verified'};
    const opened = await openToolMenu(job, Math.min(toolBudgetMs(job), TIMEOUTS.toolMenuMs * 2));
    if (!opened.ok) {
      return {
        ok: false,
        tool: missing[0],
        aborted: opened.reason === 'aborted',
        reason: opened.reason === 'aborted' ? 'aborted' : 'not_verified'
      };
    }
    let failure = null;
    try {
      for (let index = 0; index < missing.length; index += 1) {
        if (job.finished || job.signal.aborted) {
          failure = {tool: missing[index], aborted: true, reason: 'aborted'};
          break;
        }
        const tool = missing[index];
        let state = {found: false, checked: false};
        try {
          state = isFunction(selectors.toolMenuItemState)
            ? selectors.toolMenuItemState(doc, tool) || state
            : state;
        } catch (_) {
          state = {found: false, checked: false};
        }
        if (!state.found) {
          let spec = null;
          try {
            spec = isFunction(selectors.resolveToolSpec) ? selectors.resolveToolSpec(tool) : null;
          } catch (_) {
            spec = null;
          }
          const parentLabels = toolParentLabels(spec);
          if (parentLabels.length && isFunction(selectors.resolveToolMenuItem) && isFunction(selectors.clickToolMenuItem)) {
            try {
              const nested = await openToolParentFor(
                job,
                selectors,
                doc,
                tool,
                spec,
                function () { return remainingHardMs(job); }
              );
              if (nested.aborted || job.finished || job.signal.aborted) {
                failure = {tool: tool, aborted: true, reason: 'aborted'};
                break;
              }
              if (nested.ok) {
                try {
                  state = selectors.toolMenuItemState(doc, tool) || state;
                } catch (_) {
                  state = {found: false, checked: false};
                }
              }
            } catch (_) {
              state = {found: false, checked: false};
            }
          }
        }
        if (!(state.found && state.checked)) {
          failure = {tool: tool, reason: state.found ? 'superseded' : 'not_verified'};
          break;
        }
      }
    } finally {
      await closeToolMenu(job, opened.button);
    }
    if (failure) return Object.assign({ok: false}, failure);
    return {ok: true};
  }

  async function ensureTools(job, tools) {
    const wanted = normalizeToolList(tools);
    if (!wanted.length) return {ok: true, applied: [], temporaryChatExited: false, modeReapplied: true};
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    if (
      !selectors ||
      !doc ||
      !isFunction(selectors.toolMenuButton) ||
      !isFunction(selectors.isToolActive) ||
      !isFunction(selectors.clickToolMenuItem)
    ) {
      return {ok: false, code: 'tool_unavailable', tool: wanted[0], reason: 'selector_unavailable'};
    }

    // Unknown labels fail before any menu is opened: no silent skip.
    if (isFunction(selectors.resolveToolSpec)) {
      for (let index = 0; index < wanted.length; index += 1) {
        if (!selectors.resolveToolSpec(wanted[index])) {
          return {ok: false, code: 'tool_unavailable', tool: wanted[index], reason: 'item_not_found'};
        }
      }
    }

    let evidence = await settleTemporaryEvidence(job);
    if (evidence !== 'none') uniquePush(job.flags, 'temporary_chat');
    const needsNormal = wanted.filter(function (tool) {
      return isFunction(selectors.toolRequiresNewChat) && selectors.toolRequiresNewChat(tool);
    });
    let temporaryChatExited = false;
    let modeReapplied = true;
    if (needsNormal.length && evidence !== 'none') {
      if (job.method === 'gemini.reply' || (job.params && job.params.conversation_id)) {
        return {ok: false, code: 'temporary_chat_requires_new_chat', tool: needsNormal[0], reason: 'reply_not_allowed'};
      }
      const exit = await exitTemporaryChat(job);
      if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: needsNormal[0]};
      if (!exit.ok) {
        uniquePush(job.flags, 'temporary_chat_exit_failed');
        return {ok: false, code: 'temporary_chat_requires_new_chat', tool: needsNormal[0], reason: exit.reason || 'exit_failed'};
      }
      uniquePush(job.flags, 'temporary_chat_exited');
      uniquePush(job.flags, 'temporary_chat_exit_' + exit.strategy);
      evidence = 'none';
      temporaryChatExited = true;
      job.tempExitAttempted = true;
      // New chat resets mode selection: re-apply and verify the requested
      // mode in the fresh normal conversation before enabling tools.
      const wantedMode = typeof job.params.mode === 'string' ? collapseWhitespace(job.params.mode) : '';
      if (wantedMode && !/^auto$/i.test(wantedMode) && !/^default$/i.test(wantedMode)) {
        modeReapplied = false;
        const remode = await ensureMode(job, wantedMode);
        if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: needsNormal[0]};
        if (!remode.ok) {
          if (remode.reason === 'aborted') return {ok: false, aborted: true, tool: needsNormal[0]};
          return {
            ok: false,
            code: 'mode_unavailable',
            tool: needsNormal[0],
            reason: remode.reason || 'unavailable',
            temporaryChatExited: true,
            modeReapplied: false
          };
        }
        if (remode.selected) uniquePush(job.flags, 'mode_selected');
        modeReapplied = true;
      }
    }

    if (toolBudgetMs(job) < 500) {
      return {ok: false, code: 'tool_unavailable', tool: wanted[0], reason: 'deadline', temporaryChatExited, modeReapplied};
    }

    const applied = [];
    for (let index = 0; index < wanted.length; index += 1) {
      if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: wanted[index]};
      if (toolBudgetMs(job) < 500) {
        return {ok: false, code: 'tool_unavailable', tool: wanted[index], reason: 'deadline', temporaryChatExited, modeReapplied};
      }
      const tool = wanted[index];
      let outcome = await activateTool(job, tool, toolBudgetMs(job));
      if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: tool};
      if (!outcome.ok && !outcome.aborted && evidence === 'heuristic' && !job.tempExitAttempted) {
        // Reactive fallback for the ambiguous heuristic: one exit attempt,
        // then re-apply mode and every requested tool in the new normal chat.
        job.tempExitAttempted = true;
        const exit = await exitTemporaryChat(job);
        if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: tool};
        if (exit.ok) {
          uniquePush(job.flags, 'temporary_chat_exited');
          uniquePush(job.flags, 'temporary_chat_exit_' + exit.strategy);
          evidence = 'none';
          temporaryChatExited = true;
          modeReapplied = false;
          const wantedMode = typeof job.params.mode === 'string' ? collapseWhitespace(job.params.mode) : '';
          if (wantedMode && !/^auto$/i.test(wantedMode) && !/^default$/i.test(wantedMode)) {
            const remode = await ensureMode(job, wantedMode);
            if (job.finished || job.signal.aborted) return {ok: false, aborted: true, tool: tool};
            if (!remode.ok) {
              if (remode.reason === 'aborted') return {ok: false, aborted: true, tool: tool};
              return {
                ok: false,
                code: 'mode_unavailable',
                tool: tool,
                reason: remode.reason || 'unavailable',
                temporaryChatExited: true,
                modeReapplied: false
              };
            }
            if (remode.selected) uniquePush(job.flags, 'mode_selected');
          }
          modeReapplied = true;
          applied.length = 0;
          if (isObject(job.toolVerified)) {
            for (const key of Object.keys(job.toolVerified)) delete job.toolVerified[key];
          }
          // Restart from the first tool: the new chat dropped earlier chips.
          index = -1;
          continue;
        }
        uniquePush(job.flags, 'temporary_chat_exit_failed');
      }
      if (!outcome.ok) {
        return {
          ok: false,
          code: 'tool_unavailable',
          tool: tool,
          reason: outcome.reason || 'not_verified',
          temporaryChatExited,
          modeReapplied
        };
      }
      if (outcome.via === 'checked') uniquePush(job.flags, 'tool_checked_state');
      // A later activation may supersede an earlier checked-only tool; drop
      // the cached markers so nothing can mistake them for fresh evidence.
      if (isObject(job.toolVerified)) {
        for (const key of Object.keys(job.toolVerified)) {
          if (key !== tool && job.toolVerified[key] === 'checked') delete job.toolVerified[key];
        }
      }
      applied.push(tool);
    }

    // Fresh final verification after every tool/menu mutation: chips are read
    // from the live DOM, and checked-only tools are re-read in a freshly
    // reopened menu. A cached checked marker is never accepted as proof.
    const fresh = await verifyToolsFresh(job, wanted);
    if (!fresh.ok) {
      if (fresh.aborted) return {ok: false, aborted: true, tool: fresh.tool || wanted[0]};
      return {
        ok: false,
        code: 'tool_unavailable',
        tool: fresh.tool || wanted[0],
        reason: fresh.reason || 'not_verified',
        temporaryChatExited,
        modeReapplied
      };
    }
    return {ok: true, applied: applied, temporaryChatExited, modeReapplied};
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
    // Defensive guard for any future reordering: once insertion starts the
    // Temporary Chat exit must refuse to switch conversations.
    job.insertStarted = true;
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
  // Generated media capture (opt-in per request: params.captureMedia)
  //
  // Content owns the page DOM: it clicks Gemini's own download controls and
  // reads same-origin blob bytes. The background owns downloads interception,
  // path policy and offscreen blob materialization. No cookie, token or
  // authorization header is ever read here.
  // ---------------------------------------------------------------------------

  function mediaKindCap(kind) {
    return MEDIA_BLOB_CAP_BYTES[kind] || MEDIA_BLOB_CAP_BYTES.image;
  }

  function mediaBudgetMs(job, slots) {
    let kindBudget = 0;
    for (let index = 0; index < slots.length; index += 1) {
      const perKind = MEDIA_TIMEOUT_MS[slots[index].kind] || MEDIA_TIMEOUT_MS.image;
      if (perKind > kindBudget) kindBudget = perKind;
    }
    if (!kindBudget) kindBudget = MEDIA_TIMEOUT_MS.hard;
    const remaining = remainingHardMs(job) - MEDIA_DEADLINE_MARGIN_MS;
    return Math.max(0, Math.min(kindBudget, remaining, MEDIA_TIMEOUT_MS.hard));
  }

  function buildMediaSlots(extracted) {
    const media = extracted && Array.isArray(extracted.media) ? extracted.media : [];
    const handles = extracted && Array.isArray(extracted.mediaHandles) ? extracted.mediaHandles : [];
    // Handles are matched by URL, not by index: sanitization may drop entries
    // from the media list and shift indices.
    const byUrl = new Map();
    for (let index = 0; index < handles.length; index += 1) {
      const handle = handles[index];
      if (handle && typeof handle.url === 'string' && !byUrl.has(handle.url)) byUrl.set(handle.url, handle);
    }
    const slots = [];
    for (let index = 0; index < media.length && slots.length < MEDIA_MAX_SLOTS; index += 1) {
      const entry = media[index];
      if (!entry || entry.path || typeof entry.url !== 'string') continue;
      if (!entry.url || entry.url.length > 4096) continue;
      const handle = byUrl.get(entry.url) || null;
      const controlElement = handle && handle.control ? handle.control.element : null;
      const hasUsableControl = !!(controlElement &&
        !isDisabledControl(controlElement) &&
        controlElement.isConnected !== false);
      let mode = 'skip';
      if (hasUsableControl) mode = 'download';
      else if (/^blob:/i.test(entry.url)) mode = 'blob';
      if (mode === 'skip') continue;
      slots.push({
        i: index,
        url: entry.url,
        kind: entry.kind === 'video' || entry.kind === 'audio' ? entry.kind : 'image',
        mime: typeof entry.mime === 'string' ? entry.mime.slice(0, 128) : '',
        alt: typeof entry.alt === 'string' ? entry.alt.slice(0, 200) : '',
        width: isFiniteNumber(entry.width) ? entry.width : 0,
        height: isFiniteNumber(entry.height) ? entry.height : 0,
        mode: mode
      });
    }
    return slots;
  }

  function mediaMenuLabelMatches(item, labelRe) {
    if (!item) return false;
    const labels = [];
    const push = function (value) {
      const text = collapseWhitespace(value);
      if (text && labels.indexOf(text) === -1) labels.push(text);
    };
    push(getAttribute(item, 'aria-label'));
    push(getAttribute(item, 'title'));
    // Child text first: an icon ligature (mat-icon "download") in the button's
    // textContent must not turn the visible "Download" label into
    // "downloadDownload".
    const children = item.children ? Array.prototype.slice.call(item.children, 0, 8) : [];
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index];
      const tag = child && typeof child.tagName === 'string' ? child.tagName.toLowerCase() : '';
      if (tag === 'mat-icon') continue;
      push(typeof child.textContent === 'string' ? child.textContent : '');
    }
    const text = collapseWhitespace(typeof item.textContent === 'string' ? item.textContent : '');
    if (text) {
      push(text);
      push(text.split(/\s{2,}|[|·•]/)[0]);
    }
    for (let index = 0; index < labels.length; index += 1) {
      if (labels[index] && labelRe.test(labels[index])) return true;
    }
    return false;
  }

  function visibleMediaMenuItems(selectors, doc) {
    if (!doc || !selectors || !isFunction(selectors.queryAll)) return [];
    const configured = selectors.SELECTORS && Array.isArray(selectors.SELECTORS.mediaDownloadMenuItem)
      ? selectors.SELECTORS.mediaDownloadMenuItem
      : [];
    const itemSelectors = [];
    const pushSelector = function (value) {
      if (typeof value === 'string' && value && itemSelectors.indexOf(value) === -1) itemSelectors.push(value);
    };
    for (let index = 0; index < configured.length; index += 1) pushSelector(configured[index]);
    [
      'button[jslog^="185865"]',
      '[jslog^="185865"]',
      'gem-menu-item[role="menuitem"][data-test-id="image-download-button"]',
      'gem-menu-item[data-test-id="image-download-button"]',
      '[data-test-id="image-download-button"]',
      '[role="menuitem"]',
      'button.mat-mdc-menu-item',
      'gem-menu-item'
    ].forEach(pushSelector);
    let items = [];
    const panels = selectors.queryAll(doc, ['[role="menu"]', '.mat-mdc-menu-panel', 'gem-menu']);
    for (let index = 0; index < panels.length; index += 1) {
      const panel = panels[index];
      try {
        items = items.concat(selectors.queryAll(panel, itemSelectors));
      } catch (_) {
        // Continue with other open menus.
      }
    }
    const seen = new Set();
    const out = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || seen.has(item)) continue;
      seen.add(item);
      if (isDisabledControl(item)) continue;
      if (isFunction(selectors.isVisible) && !selectors.isVisible(item)) continue;
      out.push(item);
    }
    return out;
  }

  async function clickMediaDownload(job, handle) {
    const selectors = getSelectors(job.env);
    if (!handle || !handle.control || !handle.control.element) return {ok: false, reason: 'detached'};
    const control = handle.control;
    if (control.element.isConnected === false) return {ok: false, reason: 'detached'};
    if (isDisabledControl(control.element)) return {ok: false, reason: 'control_disabled'};
    if (selectors && isFunction(selectors.isVisible) && !selectors.isVisible(control.element)) {
      return {ok: false, reason: 'control_hidden'};
    }
    if (control.kind !== 'menu') {
      return clickElement(control.element) ? {ok: true, via: 'button'} : {ok: false, reason: 'click_failed'};
    }
    // Near-image More options (live menu: Download / Copy / Share / Animate)
    // or bottom Show more options (Download image) — only an exact safe
    // download label is clicked, never "Download app"/"Download Gemini".
    if (!clickElement(control.element)) return {ok: false, reason: 'click_failed'};
    const labelRe = selectors && selectors.MEDIA_DOWNLOAD_MENU_LABEL_RE
      ? selectors.MEDIA_DOWNLOAD_MENU_LABEL_RE
      : /^download(?:\s+(?:full\s+size\s+)?(?:image|video|audio))?$/i;
    let target = null;
    const appeared = await waitFor(job, function () {
      const doc = getDocument(job.env);
      if (!doc || !selectors) return false;
      const items = visibleMediaMenuItems(selectors, doc);
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (mediaMenuLabelMatches(item, labelRe)) {
          let clickable = item;
          try {
            if (isFunction(item.closest)) {
              clickable = item.closest('button, gem-menu-item, [role="menuitem"], .mat-mdc-menu-item') || item;
            }
          } catch (_) {
            clickable = item;
          }
          if (isDisabledControl(clickable)) continue;
          target = clickable;
          return true;
        }
      }
      return false;
    }, {timeoutMs: MEDIA_MENU_WAIT_MS});
    if (!appeared.ok || !target) {
      pressEscape(job);
      return {ok: false, reason: 'menu_item_missing'};
    }
    return clickElement(target) ? {ok: true, via: 'menu'} : {ok: false, reason: 'click_failed'};
  }

  function bytesToBase64Chunks(bytes) {
    if (!bytes || !bytes.length) return '';
    const encoder = typeof global.btoa === 'function' ? global.btoa : null;
    const BufferCtor = typeof global.Buffer === 'function' ? global.Buffer : null;
    if (!encoder && !BufferCtor) return null;
    const chunks = [];
    const step = 3 * 4096;
    for (let offset = 0; offset < bytes.length; offset += step) {
      const slice = bytes.subarray(offset, Math.min(bytes.length, offset + step));
      if (encoder) {
        let binary = '';
        for (let index = 0; index < slice.length; index += 1) binary += String.fromCharCode(slice[index]);
        try {
          chunks.push(encoder(binary));
        } catch (_) {
          return null;
        }
      } else {
        chunks.push(BufferCtor.from(slice).toString('base64'));
      }
    }
    return chunks.join('');
  }

  async function readBlobBytes(job, url, cap) {
    const win = getWindow(job.env);
    const fetchFn = win && typeof win.fetch === 'function'
      ? win.fetch.bind(win)
      : (typeof global.fetch === 'function' ? global.fetch.bind(global) : null);
    if (!fetchFn) return {ok: false, reason: 'fetch_unavailable'};
    const AbortCtor = (win && win.AbortController) || global.AbortController;
    const controller = typeof AbortCtor === 'function' ? new AbortCtor() : null;
    const onAbort = function () {
      if (!controller) return;
      try {
        controller.abort();
      } catch (_) {
        // Already aborted.
      }
    };
    if (job.signal && isFunction(job.signal.addEventListener)) job.signal.addEventListener('abort', onAbort);
    try {
      const response = await fetchFn(url, controller ? {signal: controller.signal} : undefined);
      if (!response || response.ok === false) return {ok: false, reason: 'fetch_failed'};
      let mime = '';
      try {
        mime = response.headers && isFunction(response.headers.get)
          ? String(response.headers.get('content-type') || '').split(';')[0].trim()
          : '';
      } catch (_) {
        mime = '';
      }
      if (response.body && isFunction(response.body.getReader)) {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
          const step = await reader.read();
          if (!step || step.done) break;
          const chunk = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value);
          total += chunk.length;
          if (total > cap) {
            try {
              const pending = reader.cancel();
              if (pending && isFunction(pending.catch)) pending.catch(function () {});
            } catch (_) {
              // Already closed.
            }
            return {ok: false, reason: 'too_large'};
          }
          chunks.push(chunk);
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (let index = 0; index < chunks.length; index += 1) {
          bytes.set(chunks[index], offset);
          offset += chunks[index].length;
        }
        return {ok: true, bytes: bytes, mime: mime};
      }
      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      if (bytes.length > cap) return {ok: false, reason: 'too_large'};
      return {ok: true, bytes: bytes, mime: mime};
    } catch (_) {
      return {ok: false, reason: 'fetch_failed'};
    } finally {
      if (job.signal && isFunction(job.signal.removeEventListener)) job.signal.removeEventListener('abort', onAbort);
    }
  }

  async function readBlobViaMain(job, url, cap) {
    const main = await postMainRequest(job, 'FETCH_BLOB', {url: url, maxBytes: cap}, 'BLOB_RESULT', Math.min(TIMEOUTS.mainWorldMs, 20000));
    if (!main.ok || !main.data || main.data.ok !== true) {
      return {ok: false, reason: main.ok ? (main.data && main.data.error) || 'main_failed' : main.reason || 'main_unavailable'};
    }
    const dataBase64 = typeof main.data.dataBase64 === 'string' ? main.data.dataBase64 : '';
    if (!dataBase64) return {ok: false, reason: 'empty_blob'};
    return {
      ok: true,
      dataBase64: dataBase64,
      mime: typeof main.data.mime === 'string' ? main.data.mime : '',
      bytes: isFiniteNumber(main.data.bytes) ? main.data.bytes : null
    };
  }

  // Runs after a complete turn was extracted, before the terminal result is
  // emitted. Failure never suppresses the answer: it adds a flag and keeps the
  // URL-only media entry.
  async function captureGeneratedMedia(job, extracted) {
    if (!job || !extracted) return;
    const slots = buildMediaSlots(extracted);
    if (!slots.length) return;
    const deadlineMs = mediaBudgetMs(job, slots);
    if (deadlineMs < 1000) {
      uniquePush(job.flags, 'media_capture_timeout');
      return;
    }

    emitState(job, 'capturing', 'media');
    const prepared = await requestRuntimeMessage(job.env, {
      type: 'GA_MEDIA_PREPARE',
      jobId: job.jobId,
      deadlineMs: Math.round(deadlineMs),
      slots: slots
    }, {timeoutMs: TIMEOUTS.mediaPrepareMs, signal: job.signal});
    if (!prepared || prepared.ok !== true || typeof prepared.token !== 'string' || !prepared.token) {
      const reason = prepared && typeof prepared.error === 'string' ? prepared.error : 'unavailable';
      uniquePush(job.flags, /unsupported/.test(reason) ? 'media_capture_unsupported' : 'media_capture_failed');
      return;
    }

    const token = prepared.token;
    const accepted = Array.isArray(prepared.slots) ? prepared.slots : [];
    const modeByIndex = new Map();
    for (let index = 0; index < accepted.length; index += 1) {
      const entry = accepted[index];
      if (entry && Number.isInteger(entry.i) && typeof entry.mode === 'string') modeByIndex.set(entry.i, entry.mode);
    }

    try {
      let blobBudget = MEDIA_MAX_PER_JOB_BYTES;
      const handles = Array.isArray(extracted.mediaHandles) ? extracted.mediaHandles : [];
      const handleByUrl = new Map();
      for (let index = 0; index < handles.length; index += 1) {
        const handle = handles[index];
        if (handle && typeof handle.url === 'string' && !handleByUrl.has(handle.url)) handleByUrl.set(handle.url, handle);
      }
      for (let index = 0; index < slots.length; index += 1) {
        const slot = slots[index];
        if (job.signal.aborted) break;
        const mode = modeByIndex.get(slot.i) || slot.mode;
        if (mode === 'download') {
          const clicked = await clickMediaDownload(job, handleByUrl.get(slot.url) || null);
          if (!clicked.ok) uniquePush(job.flags, 'media_download_failed');
          continue;
        }
        if (mode !== 'blob') continue;

        const cap = Math.min(mediaKindCap(slot.kind), blobBudget);
        if (cap <= 0) {
          uniquePush(job.flags, 'media_too_large');
          continue;
        }
        const read = await readBlobBytes(job, slot.url, cap);
        let payload = null;
        if (read.ok) {
          const encoded = bytesToBase64Chunks(read.bytes);
          if (encoded !== null) {
            payload = {dataBase64: encoded, mime: slot.mime || read.mime || '', bytes: read.bytes.length};
          }
        } else {
          const viaMain = await readBlobViaMain(job, slot.url, cap);
          if (viaMain.ok) payload = {dataBase64: viaMain.dataBase64, mime: slot.mime || viaMain.mime || '', bytes: viaMain.bytes};
          else uniquePush(job.flags, read.reason === 'too_large' ? 'media_too_large' : 'media_capture_failed');
        }
        if (!payload || !payload.dataBase64) {
          if (!payload) uniquePush(job.flags, 'media_capture_failed');
          continue;
        }
        if (isFiniteNumber(payload.bytes)) blobBudget -= payload.bytes;
        const ack = await requestRuntimeMessage(job.env, {
          type: 'GA_MEDIA_BLOB',
          token: token,
          i: slot.i,
          mime: payload.mime,
          bytes: payload.bytes,
          dataBase64: payload.dataBase64
        }, {timeoutMs: 20000, signal: job.signal});
        if (!ack || ack.ok !== true) uniquePush(job.flags, 'media_capture_failed');
      }

      const waitBudget = Math.max(
        1000,
        Math.min(deadlineMs, remainingHardMs(job) - MEDIA_DEADLINE_MARGIN_MS)
      ) + TIMEOUTS.mediaWaitSlackMs;
      if (!job.signal.aborted) {
        const outcome = await requestRuntimeMessage(job.env, {
          type: 'GA_MEDIA_WAIT',
          token: token,
          timeoutMs: Math.round(waitBudget)
        }, {timeoutMs: Math.round(waitBudget) + 2000, signal: job.signal});
        if (!outcome || outcome.ok !== true) {
          uniquePush(job.flags, 'media_capture_failed');
          return;
        }

        const captured = Array.isArray(outcome.media) ? outcome.media : [];
        const byIndex = new Map();
        for (let index = 0; index < captured.length; index += 1) {
          const entry = captured[index];
          if (entry && Number.isInteger(entry.i)) byIndex.set(entry.i, entry);
        }
        for (let index = 0; index < slots.length; index += 1) {
          const slot = slots[index];
          const entry = byIndex.get(slot.i);
          if (entry && entry.ok === true && typeof entry.path === 'string' && entry.path) {
            const merged = {
              kind: typeof entry.kind === 'string' ? entry.kind : slot.kind,
              path: entry.path,
              mime: typeof entry.mime === 'string' ? entry.mime : slot.mime || 'application/octet-stream',
              width: isFiniteNumber(entry.width) ? entry.width : slot.width,
              height: isFiniteNumber(entry.height) ? entry.height : slot.height
            };
            if (isFiniteNumber(entry.bytes)) merged.bytes = entry.bytes;
            if (typeof entry.sha256 === 'string') merged.sha256 = entry.sha256;
            extracted.media[slot.i] = merged;
          } else {
            uniquePush(job.flags, entry && typeof entry.flag === 'string' ? entry.flag : 'media_capture_failed');
          }
        }
        const outcomeFlags = Array.isArray(outcome.flags) ? outcome.flags : [];
        for (let index = 0; index < outcomeFlags.length; index += 1) uniquePush(job.flags, outcomeFlags[index]);
      }
    } finally {
      // Release without the job signal: a cancelled job must still release.
      await requestRuntimeMessage(job.env, {
        type: 'GA_MEDIA_RELEASE',
        token: token,
        cancel: job.cancelled === true
      }, {timeoutMs: 3000});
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
      finishError(job, 'conversation_not_found', 'the current page is not a Gemini conversation', {
        retryable: false,
        detail: isImageSurfaceUrl(url) ? {reason: 'image_surface_without_conversation'} : undefined
      });
      return false;
    }
    if (
      !url ||
      (current !== requested &&
        url.indexOf('/app/' + requested) === -1 &&
        url.indexOf('/image/' + requested) === -1)
    ) {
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
      const tempEvidence = isFunction(selectors.temporaryChatEvidence)
        ? selectors.temporaryChatEvidence(doc)
        : (isFunction(selectors.isTemporaryChat) && safeBoolean(selectors.isTemporaryChat, doc) ? 'heuristic' : 'none');
      if (tempEvidence !== 'none') uniquePush(job.flags, 'temporary_chat');
      emitState(job, 'preparing', 'surface');

      // Resolve Temporary Chat before mode selection when a requested tool
      // requires a normal chat: the exit creates a new conversation, so mode
      // and tools must be selected and verified in the resulting normal chat.
      const toolPreflight = await exitTemporaryChatForTools(job, job.params.tools);
      if (job.finished) return;
      if (!toolPreflight.ok) {
        if (toolPreflight.aborted) return;
        finishError(job, 'temporary_chat_requires_new_chat', 'Deep research is not available in Temporary Chat', {
          retryable: false,
          detail: {
            tool: typeof toolPreflight.tool === 'string' ? toolPreflight.tool.slice(0, MAX_TOOL_LABEL_CHARS) : null,
            reason: typeof toolPreflight.reason === 'string' ? toolPreflight.reason : null,
            flags: job.flags.slice(-10)
          }
        });
        return;
      }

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
            detail: {
              tool: typeof tools.tool === 'string' ? tools.tool.slice(0, MAX_TOOL_LABEL_CHARS) : null,
              reason: typeof tools.reason === 'string' ? tools.reason : null,
              flags: job.flags.slice(-10)
            }
          });
          return;
        }
        if (tools.code === 'mode_unavailable') {
          finishError(job, 'mode_unavailable', 'the requested mode could not be selected after leaving Temporary Chat', {
            retryable: false,
            detail: {
              mode: collapseWhitespace(job.params.mode).slice(0, MAX_MODE_CHARS),
              reason: String(tools.reason || 'unavailable'),
              flags: job.flags.slice(-10)
            }
          });
          return;
        }
        finishError(job, 'tool_unavailable', 'the requested tool could not be enabled', {
          retryable: false,
          detail: {
            tool: typeof tools.tool === 'string' ? tools.tool.slice(0, MAX_TOOL_LABEL_CHARS) : null,
            reason: typeof tools.reason === 'string' ? tools.reason : 'unavailable',
            surface: job.surface,
            flags: job.flags.slice(-10)
          }
        });
        return;
      }
      if (tools.temporaryChatExited && tools.modeReapplied === false) {
        const modeAfter = await ensureMode(job, job.params.mode);
        if (job.finished) return;
        if (!modeAfter.ok) {
          if (modeAfter.reason === 'aborted') return;
          finishError(job, 'mode_unavailable', 'the requested mode could not be selected after leaving Temporary Chat', {
            retryable: false,
            detail: {
              mode: collapseWhitespace(job.params.mode).slice(0, MAX_MODE_CHARS),
              reason: String(modeAfter.reason || 'unavailable'),
              flags: job.flags.slice(-10)
            }
          });
          return;
        }
        if (modeAfter.selected) uniquePush(job.flags, 'mode_selected');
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
  // Approval reattach (GA_APPROVE / GA_DETACH)
  //
  // GA_APPROVE never resends the prompt: it creates a fresh observation
  // session for the same job id and sequence base, clicks the pending control
  // at most once, and replies before the first observation event.
  // ---------------------------------------------------------------------------

  const APPROVAL_ACTIONS = Object.freeze(['approve', 'reject']);
  const MAX_INTENT_CHARS = 128;
  const APPROVAL_INTENT_MEMORY = 20;

  function validateApprovalMessage(message) {
    if (!isObject(message)) return invalid('message must be an object');
    if (typeof message.jobId !== 'string' || !message.jobId || message.jobId.length > MAX_JOB_ID_CHARS) {
      return invalid('jobId must be a non-empty string');
    }
    if (typeof message.intentId !== 'string' || !message.intentId || message.intentId.length > MAX_INTENT_CHARS) {
      return invalid('intentId must be a non-empty string');
    }
    if (message.action !== undefined && APPROVAL_ACTIONS.indexOf(message.action) === -1) {
      return invalid('unknown approval action');
    }
    if (message.seqBase !== undefined && !(Number.isInteger(message.seqBase) && message.seqBase >= 0)) {
      return invalid('seqBase must be a non-negative integer');
    }
    if (message.surface !== undefined && message.surface !== 'chat' && message.surface !== 'task') {
      return invalid('unknown surface');
    }
    if (message.deadlineAt !== undefined && message.deadlineAt !== null && !isFiniteNumber(message.deadlineAt)) {
      return invalid('deadlineAt must be epoch milliseconds');
    }
    if (
      message.maxAnswerBytes !== undefined &&
      message.maxAnswerBytes !== null &&
      !(isFiniteNumber(message.maxAnswerBytes) && message.maxAnswerBytes > 0)
    ) {
      return invalid('maxAnswerBytes must be a positive number');
    }
    if (message.settleMs !== undefined && message.settleMs !== null && !isFiniteNumber(message.settleMs)) {
      return invalid('settleMs must be milliseconds');
    }
    if (message.hiddenSettleMs !== undefined && message.hiddenSettleMs !== null && !isFiniteNumber(message.hiddenSettleMs)) {
      return invalid('hiddenSettleMs must be milliseconds');
    }
    if (message.tools !== undefined && message.tools !== null) {
      if (!Array.isArray(message.tools)) return invalid('tools must be an array');
      if (message.tools.length > MAX_TOOLS) return invalid('too many tools (max ' + MAX_TOOLS + ')');
      for (let index = 0; index < message.tools.length; index += 1) {
        const tool = message.tools[index];
        if (typeof tool !== 'string' || !tool || tool.length > MAX_TOOL_LABEL_CHARS) {
          return invalid('tools entries must be short strings');
        }
      }
    }
    return {ok: true};
  }

  function approvalIntentMap(driver) {
    if (!(driver.approvalIntents instanceof Map)) driver.approvalIntents = new Map();
    return driver.approvalIntents;
  }

  function recordApprovalIntent(driver, intentId, outcome) {
    const map = approvalIntentMap(driver);
    map.set(intentId, outcome);
    while (map.size > APPROVAL_INTENT_MEMORY) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  function approvalReply(fields) {
    const meta = isObject(fields) ? fields : {};
    const reply = {
      ok: true,
      accepted: true,
      clicked: meta.clicked === true,
      alreadyRunning: meta.alreadyRunning === true,
      startDisabled: meta.startDisabled === true,
      host: typeof meta.host === 'string' ? meta.host : 'none'
    };
    if (meta.rejected === true) reply.rejected = true;
    return reply;
  }

  function markApprovalClick(job, outcome) {
    if (!job.approval) return;
    job.approval.clicked = outcome.clicked === true;
    job.approval.clickedAt = outcome.clicked ? nowOf(job.env) : null;
    if (outcome.clicked) uniquePush(job.flags, 'approval_clicked');
  }

  // Locate the pending control on the live DOM and act at most once. No
  // composer, surface, mode or tool work happens here.
  function locateApproval(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    const outcome = {clicked: false, alreadyRunning: false, startDisabled: false, host: 'none'};
    const fail = function (code, message, retryable, detail) {
      outcome.error = {code: code, message: message, retryable: retryable === true};
      if (detail !== undefined) outcome.error.detail = detail;
      return outcome;
    };
    if (!selectors || !doc) {
      outcome.host = 'unavailable';
      outcome.startDisabled = true;
      return fail('internal_error', 'the page DOM or selectors are unavailable', false, {reason: 'selector_unavailable'});
    }
    const action = job.approval ? job.approval.action : 'approve';
    const attention = job.surface === 'task' && isFunction(selectors.getTaskAttention)
      ? safeFind(selectors.getTaskAttention, doc)
      : null;

    if (action === 'reject') {
      outcome.rejected = true;
      // Deny is its own ladder; a plan's Cancel is the only other reject
      // control. A start-like button is never clicked for a reject.
      let deny = job.surface === 'task' && isFunction(selectors.findTaskDenyButton)
        ? safeFind(selectors.findTaskDenyButton, doc)
        : null;
      if (!deny && isFunction(selectors.findDeepResearchPlan)) {
        const plan = safeFind(selectors.findDeepResearchPlan, doc);
        if (plan && plan.present && plan.cancelButton) deny = plan.cancelButton;
      }
      if (deny && !isDisabledControl(deny) && clickElement(deny)) {
        outcome.clicked = true;
        outcome.host = 'cancel';
        markApprovalClick(job, outcome);
        return outcome;
      }
      outcome.host = 'none';
      return fail('approval_required', 'no reject control was found on the page', false, {
        kind: job.approval ? job.approval.kind : 'generic',
        reason: 'reject_control_missing'
      });
    }

    if (attention && attention.approvalButton) {
      outcome.host = 'task_approval';
      if (isDisabledControl(attention.approvalButton)) {
        outcome.startDisabled = true;
        return outcome;
      }
      if (clickElement(attention.approvalButton)) {
        outcome.clicked = true;
        markApprovalClick(job, outcome);
      } else {
        outcome.startDisabled = true;
      }
      return outcome;
    }

    // The plan card is ordinary chat UI even when the job was started on the
    // task surface, so it is checked after task attention for both surfaces.
    const plan = isFunction(selectors.findDeepResearchPlan) ? safeFind(selectors.findDeepResearchPlan, doc) : null;
    if (plan && plan.present) {
      outcome.host = 'deep_research_plan';
      if (plan.startEnabled && plan.startButton && !isDisabledControl(plan.startButton)) {
        if (clickElement(plan.startButton)) {
          outcome.clicked = true;
          markApprovalClick(job, outcome);
        } else {
          outcome.startDisabled = true;
        }
      } else {
        outcome.startDisabled = true;
      }
      return outcome;
    }

    const parkedAttention = !!(attention && attention.parked);
    const parkedRequest = parkedAttention ||
      (job.approval && job.approval.kind === 'task_parked') ||
      (job.surface === 'task' && job.approval && job.approval.kind === 'task_parked');
    if (parkedRequest) {
      outcome.host = 'task_parked';
      let resume = attention && attention.resumeButton ? attention.resumeButton : null;
      if (!resume && isFunction(selectors.findTaskResumeButton)) resume = safeFind(selectors.findTaskResumeButton, doc);
      if (!resume && isFunction(selectors.findTaskApprovalButton)) resume = safeFind(selectors.findTaskApprovalButton, doc);
      if (resume && isDisabledControl(resume)) {
        outcome.startDisabled = true;
        return outcome;
      }
      if (resume && clickElement(resume)) {
        outcome.clicked = true;
        markApprovalClick(job, outcome);
        return outcome;
      }
      return fail(
        'approval_required',
        resume ? 'the task resume control could not be clicked' : 'no resume or approval control was found for the parked task',
        !!resume,
        {
          kind: job.approval ? job.approval.kind : 'task_parked',
          reason: resume ? 'resume_click_failed' : 'resume_control_missing'
        }
      );
    }
    if (attention && attention.running) {
      outcome.host = 'task_running';
      outcome.alreadyRunning = true;
      return outcome;
    }
    if (attention && attention.needsUser) {
      outcome.host = 'task_attention';
      outcome.startDisabled = true;
      return outcome;
    }

    // No plan card: a run is already visible (stop control or answer text).
    let textLen = 0;
    const assistants = isFunction(selectors.getAssistantResponseHosts)
      ? safeFind(selectors.getAssistantResponseHosts, doc) || []
      : [];
    const last = assistants.length ? assistants[assistants.length - 1] : null;
    const body = last && isFunction(selectors.getAssistantBody) ? safeFind(selectors.getAssistantBody, last) : null;
    if (body && typeof body.textContent === 'string') textLen = body.textContent.length;
    if ((isFunction(selectors.findStopButton) && safeFind(selectors.findStopButton, doc)) || textLen > 0) {
      outcome.host = 'already_running';
      outcome.alreadyRunning = true;
      return outcome;
    }
    outcome.host = 'none';
    return outcome;
  }

  function observeApproval(job) {
    const selectors = getSelectors(job.env);
    const doc = getDocument(job.env);
    // Fresh baseline: the pre-send baseline belongs to the original turn.
    job.baseline = selectors && doc && isFunction(selectors.captureBaseline)
      ? safeFind(selectors.captureBaseline, doc)
      : null;
    job.errorBaseline = collectErrorTexts(job);
    const plan = selectors && doc && isFunction(selectors.findDeepResearchPlan)
      ? safeFind(selectors.findDeepResearchPlan, doc)
      : null;
    job.deepResearchSeen = !!(job.approval && job.approval.kind === 'deep_research_plan') || !!(plan && plan.present);
    observeCompletion(job).catch(function () {
      if (!job.finished) {
        finishError(job, 'internal_error', 'approval observation failed', {retryable: false});
      }
    });
  }

  function startApproval(driver, message) {
    const validation = validateApprovalMessage(message);
    if (!validation.ok) return validation;
    const location = getLocation(driver.env);
    if (!location || location.hostname !== 'gemini.google.com') {
      return {ok: false, error: {code: 'bad_request', message: 'not on gemini.google.com', retryable: false}};
    }

    const intentId = message.intentId;
    const recorded = approvalIntentMap(driver).get(intentId);
    if (recorded) {
      // Same intent, same page session: never click twice.
      return approvalReply({
        clicked: false,
        alreadyRunning: recorded.alreadyRunning === true || recorded.clicked === true,
        startDisabled: recorded.startDisabled,
        host: recorded.host,
        rejected: recorded.rejected === true
      });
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

    const surface = message.surface === 'task' || message.approvalKind === 'task_approval' || message.approvalKind === 'task_parked'
      ? 'task'
      : 'chat';
    const now = nowOf(driver.env);
    // Reattach observation gets a fresh bounded deadline from the approval /
    // outcome budget. The background's message.deadlineAt can still be the
    // original ask's short/stale deadline (for example a parked Deep Research
    // job approved long after the 180 s chat ceiling): never let that kill the
    // resumed observation immediately. A Deep Research/task approval observes
    // up to the 30 min task/director ceiling; a normal chat approval stays on
    // the 180 s chat ceiling.
    const approvalCeiling = approvalUsesLongCeiling(message, driver.env) ? TIMEOUTS.taskHardMs : TIMEOUTS.chatHardMs;
    const freshDeadlineAt = now + approvalCeiling;
    const pseudo = {jobId: message.jobId, method: 'gemini.approve', params: {}};
    pseudo.params.deadlineAt = freshDeadlineAt;
    if (isFiniteNumber(message.maxAnswerBytes)) pseudo.params.maxAnswerBytes = message.maxAnswerBytes;
    if (isFiniteNumber(message.settleMs)) pseudo.params.settleMs = message.settleMs;
    if (isFiniteNumber(message.hiddenSettleMs)) pseudo.params.hiddenSettleMs = message.hiddenSettleMs;
    if (surface === 'task') pseudo.params.surface = 'task';
    if (Array.isArray(message.tools)) pseudo.params.tools = message.tools.slice(0, MAX_TOOLS);
    const job = createJob(pseudo, driver.env, driver);
    job.reattach = true;
    job.seq = Number.isInteger(message.seqBase) && message.seqBase >= 0 ? message.seqBase : 0;
    job.surface = surface;
    job.acceptedAt = now;
    job.approval = {
      intentId: intentId,
      action: message.action === 'reject' ? 'reject' : 'approve',
      kind: typeof message.approvalKind === 'string' && message.approvalKind ? message.approvalKind : 'generic',
      clicked: false,
      clickedAt: null
    };
    driver.activeJob = job;

    let outcome;
    try {
      outcome = locateApproval(job);
    } catch (_) {
      outcome = {clicked: false, alreadyRunning: false, startDisabled: true, host: 'error'};
      outcome.error = {code: 'internal_error', message: 'approval control lookup failed', retryable: false};
    }
    if (outcome.error) {
      // Typed failure: nothing was clicked and no observation session starts.
      job.finished = true;
      try {
        cleanupJob(job);
      } catch (_) {
        // Best effort cleanup.
      }
      driver.activeJob = null;
      const error = outcome.error;
      const reply = {
        ok: false,
        error: {
          code: typeof error.code === 'string' && error.code ? error.code : 'approval_required',
          message: typeof error.message === 'string' && error.message ? error.message : 'no approval control was found on the page',
          retryable: error.retryable === true
        }
      };
      if (isObject(error.detail)) reply.error.detail = error.detail;
      return reply;
    }
    recordApprovalIntent(driver, intentId, {
      clicked: outcome.clicked,
      alreadyRunning: outcome.alreadyRunning,
      startDisabled: outcome.startDisabled,
      host: outcome.host,
      rejected: outcome.rejected === true
    });

    if (outcome.rejected === true) {
      // Reject: no observation. The background reduces the monotonic cancel.
      job.finished = true;
      driver.activeJob = null;
      return approvalReply(outcome);
    }

    // Reply first: the observation starts in a later microtask so no GA_EVENT
    // can precede the GA_APPROVE ack.
    Promise.resolve()
      .then(function () {
        if (job.finished || job.detached) return;
        observeApproval(job);
      })
      .catch(function () {
        if (!job.finished) finishError(job, 'internal_error', 'approval observation failed', {retryable: false});
      });
    return approvalReply(outcome);
  }

  function detachJob(driver, jobId) {
    const job = driver.activeJob;
    if (!job || job.finished) return {ok: true, detached: false};
    if (typeof jobId === 'string' && jobId && job.jobId !== jobId) return {ok: true, detached: false};
    job.detached = true;
    job.finished = true;
    try {
      cleanupJob(job);
    } catch (_) {
      // Detach is best effort; the session is dropped either way.
    }
    driver.activeJob = null;
    return {ok: true, detached: true};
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
      approvalIntents: new Map(),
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
    else if (message.type === 'GA_APPROVE') reply = startApproval(driver, message);
    else if (message.type === 'GA_DETACH') reply = detachJob(driver, message.jobId);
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
    job.captureMedia = !!(job.params && job.params.captureMedia === true);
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
    if (job.terminalPending) {
      // A terminal (extraction/media capture) is in flight: abort it and let
      // that path emit the cancelled event, so exactly one terminal is sent.
      try {
        job.signal.abort();
      } catch (_) {
        // The pending terminal still checks job.cancelled.
      }
      return {ok: true, cancelled: true};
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
