// gemini-advice background service worker (MV3).
//
// One replaceable relay/reducer around a durable job store:
//
//   native bridge (OpenCode)  <->  this worker  <->  Gemini content script
//                                   |
//                                   +-> popup / options / side panel
//
// It owns the bounded job queue (up to maxConcurrentJobs active slots, default
// 3), a pooled set of owned unfocused Gemini tabs in one window/group, the
// legacy activeJob alias, per-job watchdogs, and durable journal writes. Every listener is
// registered synchronously at the top level; all async setup happens behind
// one `ensureReady()` promise that is recreated on every worker wake.
// Correctness never assumes this worker survives: job state is persisted after
// every transition and reconciled on wake.
//
// Messaging contracts
// ===================
//
// Native bridge frames (see lib/protocol.js):
//   host -> worker  request  {v,type:"request",id,method,params,deadlineMs?}
//   host -> worker  cancel   {v,type:"cancel",id,reason?}
//   host -> worker  ack      {v,type:"ack",id,terminal?}
//   host -> worker  error    {v,type:"error",id?,code,message?}
//   worker -> host  progress {v,type:"progress",id,state,seq?,detail?}
//   worker -> host  result   {v,type:"result",id,result}
//   worker -> host  error    {v,type:"error",id?,code,message?,detail?}
//   worker -> host  ack      {v,type:"ack",id,terminal?}
//
// Methods: gemini.ask / gemini.task / gemini.reply enqueue jobs;
// gemini.status (health|cancel), gemini.result and gemini.approve are bounded
// control calls. A cancel with reason "soft_wait" closes only the bridge
// request: the job keeps running under its own budgets and is collected later
// with gemini.result.
//
// UI messages (popup/options runtime.sendMessage, side panel port
// name "sidepanel"):
//   -> worker  GET_STATE | SET_PAUSED {paused} | STOP_ALL (alias KILL) |
//              CANCEL_JOB {jobId} | CLEAR_QUEUE | OPEN_GEMINI | OPEN_PANEL |
//              OPEN_OPTIONS | SAVE_SETTINGS {settings} | DIAGNOSTICS | PING
//   worker ->  {type:"STATE_SNAPSHOT"|"STATE_PATCH"|"STATE"|"STATE_UPDATE",
//               state} and {type:"SETTINGS_CHANGED", settings}
//
// Gemini content script (content/gemini-isolated.js) via tabs.sendMessage:
//   worker -> tab  GA_RUN   {jobId, method:"gemini.ask"|"gemini.reply"|
//                            "gemini.task", params:{prompt, context?, mode?,
//                            surface?, conversation_id?, files?, inlineText?,
//                            deadlineAt?, maxAnswerBytes?}}
//                  -> {ok:true, accepted:true}
//                   | {ok:false, error:{code,message,retryable,activeJobId?}}
//   worker -> tab  GA_CANCEL {jobId, reason?} -> {ok:true, cancelled:boolean}
//   worker -> tab  GA_APPROVE {jobId, intentId, action, approvalKind, surface,
//                             seqBase, deadlineAt?, maxAnswerBytes?}
//                  -> {ok:true, accepted:true, clicked, alreadyRunning,
//                      startDisabled, host?}
//                   | {ok:false, error:{code,message,retryable,activeJobId?}}
//   worker -> tab  GA_DETACH {jobId} -> {ok:true, detached:boolean}
//   worker -> tab  GA_PING   {}               -> {ok:true, health:{activeJobId?,
//                                                 activeState?, url, surface, ...}}
//   Media capture (content <-> worker, internal messages):
//     GA_MEDIA_PREPARE {jobId, deadlineMs, slots[]} -> {ok, token, deadlineAt,
//                                                    slots:[{i,mode}]} | {ok:false,error}
//     GA_MEDIA_BLOB {token, i, mime, bytes, dataBase64} -> {ok, bytes, sha256?} | {ok:false,error}
//     GA_MEDIA_WAIT {token, timeoutMs} -> {ok, media[], flags[]}
//     GA_MEDIA_RELEASE {token, cancel} -> {ok, cancelled}
//   Offscreen document (worker <-> offscreen): {target:"offscreen", type:
//     "GA_BLOB_CREATE", id, mime, dataBase64} -> {ok, url, sha256?, bytes, mime,
//     width?, height?}; {target:"offscreen", type:"GA_BLOB_REVOKE", id} -> {ok}
//   tab -> worker  GA_EVENT  {jobId, seq, event}
//                  event.kind = "state"  {state, stage?, elapsedMs?} (no answer)
//                             | "result" {result:{state:"complete"|"partial"|
//                                          "requires_action", answer, citations,
//                                          media, conversation_id, ...}}
//                             | "error"  {code, message, retryable?, detail?}
//   seq increases from 1 per job; duplicates are ignored by (jobId, seq).
//   Exactly one terminal event is emitted per job. GA_RUN is sent at most once
//   per job: the job record (write-ahead run marker + submit intent) is
//   persisted before the send, and a timeout or reconnect never resends it.
//
// Security: only messages from this extension id are accepted, content events
// only from the tab of their job, and no cookie, token or credential is ever
// read or logged. Deadlines are one-shot watchdogs plus alarms as durable
// backstops; nothing here polls for completion.

import {
  APPROVAL_ACTIONS,
  DEFAULT_PREVIEW_BYTES,
  HARD_RESULT_BYTES,
  METHODS,
  SOFT_RELEASE_REASON,
  STATES,
  TIMEOUTS,
  WAIT_DEFAULTS,
  byteLengthUtf8,
  createResultEnvelope,
  isKnownErrorCode,
  isObject,
  makeErrorEnvelope,
  normalizeApproveParams,
  normalizeAskParams,
  normalizeReplyParams,
  normalizeTaskParams,
  sanitizeMarkdown,
  sanitizeText,
  truncateUtf8,
  validateRequestParams,
} from "./lib/protocol.js";
import { createJobStore } from "./lib/store.js";
import { DEFAULT_BUDGETS, createInitialJob, deadlineFor, isTerminal, reduceJob } from "./lib/jobs.js";
import { createWatchdog } from "./lib/watchdog.js";
import { createNativeBridge } from "./lib/bridge.js";
import {
  MEDIA_LIMITS,
  createMediaCapture,
  isAllowedBlobMime,
  isAllowedMediaUrl,
  mediaRelativePath,
  mimeKind,
} from "./lib/media.js";
import {
  GEMINI_APP_URL,
  TabsError,
  closeOwnTab,
  ensureGeminiTab,
  getOwnedTabs,
  getTabState,
  isGeminiUrl,
  navigateTab,
  openPoolTab,
} from "./lib/tabs.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const EXTENSION_VERSION = "0.3.0";
const NATIVE_HOST_NAME = "com.gemini.advice";
const SIDEPANEL_PORT = "sidepanel";

const INSTANCE_KEY = "bg:instanceId";
const COUNTS_KEY = "bg:counts";
const CONVERSATIONS_KEY = "conversations";
const SESSION_TAB_KEY = "tab";

const SETTINGS_DEFAULTS = Object.freeze({
  paused: false,
  defaultWaitMs: 180000,
  settleMs: 250,
  surface: "chat",
  captureMedia: false,
  maxConcurrentJobs: 3,
  maxConcurrentLongJobs: 1,
});

const SETTINGS_LIMITS = Object.freeze({
  defaultWaitMs: Object.freeze({ min: 15000, max: 1800000 }),
  settleMs: Object.freeze({ min: 50, max: 3000 }),
  maxConcurrentJobs: Object.freeze({ min: 1, max: 3 }),
  maxConcurrentLongJobs: Object.freeze({ min: 1, max: 3 }),
});

const MAX_TAB_POOL_SIZE = 3;

const SURFACE_VALUES = Object.freeze(["chat", "task", "auto"]);

const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60000;
const TAB_PING_TIMEOUT_MS = 4000;
const PRE_SUBMIT_TIMEOUT_MS = 120000;

// Shared wait defaults come from lib/protocol.js (WAIT_DEFAULTS): `ask` is the
// soft wait for prompt calls, `detach` the fast handle wait, `status` the
// control-plane bound, `result` the bounded gemini_result wait (capped at
// resultMax), `minimum` the floor and `grace` the extra time an extension
// terminal gets before an MCP soft release fires.

/** Approval control method. */
const APPROVAL_METHOD = METHODS.APPROVE;
const APPROVAL_WAIT_DEFAULT_MS = WAIT_DEFAULTS.ask;
// Approvals share the protocol's hard ceiling: a long Deep Research report can
// take minutes, and the protocol/MCP schema already allow wait_s up to 3600 s.
const APPROVAL_WAIT_MAX_MS = TIMEOUTS.hardCeiling;
/** Margin kept between the request bound and the host deadline. */
const APPROVAL_REQUEST_MARGIN_MS = 1000;
/** How many approval outcomes are kept on a job. */
const MAX_APPROVAL_HISTORY = 4;

const RESULT_WAIT_DEFAULT_MS = WAIT_DEFAULTS.result;
const RESULT_WAIT_MAX_MS = WAIT_DEFAULTS.resultMax;
// Extraction is not the preview: the content driver may return the whole
// answer (extract.js caps it at 256 KiB), the preview stays capped, and the
// full text is stored as a durable payload for gemini.result paging.
const MAX_EXTRACT_BYTES = 262144;
// A job alarm may fire this much early (timer rounding) and still be honored.
const DEADLINE_EARLY_TOLERANCE_MS = 100;

// Terminal runtimes are kept only as a small recent window: every one of them
// is already durable in the job store (and its result in the outbox), so the
// in-memory copy is a cache for gemini.result/redelivery, not an obligation.
const MAX_TERMINAL_JOBS = 50;
// Bounded requestId -> jobId index for evicted terminal jobs, so a re-sent
// bridge request is answered from the durable record instead of being
// mistaken for a new prompt (at-most-once submit).
const MAX_EVICTED_JOB_REFS = 400;
// Conversation metadata is a small routing cache, persisted whole.
const MAX_CONVERSATIONS = 200;

const PROTOCOL_STATES = new Set(STATES);

/** Internal content <-> worker media capture messages (never bridge frames). */
const MEDIA_MESSAGE_TYPES = new Set([
  "GA_MEDIA_PREPARE",
  "GA_MEDIA_BLOB",
  "GA_MEDIA_WAIT",
  "GA_MEDIA_RELEASE",
]);

// jobs.js and protocol.js deliberately use different state vocabularies. Only
// protocol STATES may cross the native bridge, so every state goes through
// this table. It is canonicalized locally (not imported from jobs.js) so a
// future protocol.js change cannot silently make a frame invalid.
const PROTOCOL_STATE_ALIASES = Object.freeze({
  idle: "queued",
  needs_tab: "tab_ready",
  completed: "complete",
  done: "complete",
  success: "complete",
  needs_user: "requires_action",
  needs_action: "requires_action",
  waiting_user: "requires_action",
  parked_task: "parked",
  error: "failed",
  timeout: "timed_out",
  canceled: "cancelled",
});
const PROTOCOL_STATE_FALLBACK = "queued";

/** Map any job/content state name onto a protocol STATES member. */
function canonicalProtocolState(value, fallback = PROTOCOL_STATE_FALLBACK) {
  if (typeof value === "string") {
    if (PROTOCOL_STATES.has(value)) return value;
    const alias = PROTOCOL_STATE_ALIASES[value];
    if (alias !== undefined && PROTOCOL_STATES.has(alias)) return alias;
  }
  return PROTOCOL_STATES.has(fallback) ? fallback : "queued";
}

const ATTENTION_STATES = new Set(["ambiguous", "needs_user", "parked"]);

/** Internal job method -> content-script method name. */
const CONTENT_METHODS = Object.freeze({
  ask: "gemini.ask",
  reply: "gemini.reply",
  task: "gemini.task",
});

/** Durable write-ahead marker for the single GA_RUN send of a job. */
const RUN_STATES = Object.freeze({
  PREPARED: "prepared",
  SENDING: "sending",
  ACCEPTED: "accepted",
  REJECTED: "rejected",
});
const RUN_STATE_VALUES = new Set(Object.values(RUN_STATES));

// ---------------------------------------------------------------------------
// Environment and in-memory state (rebuilt on every worker wake)
// ---------------------------------------------------------------------------

const api = globalThis.browser ?? globalThis.chrome ?? null;
const runtime = api?.runtime ?? null;
const tabsApi = api?.tabs ?? null;
const alarmsApi = api?.alarms ?? null;
const downloadsApi = api?.downloads ?? null;

/** Durable store facade (lib/store.js), created by ensureReady(). */
let store = null;
/** One-shot deadline registry (lib/watchdog.js), created by ensureReady(). */
let watchdog = null;
/** Native bridge client (lib/bridge.js), created by ensureReady(). */
let bridge = null;
/** Single async setup promise; every handler awaits it exactly once. */
let initPromise = null;
/** Stable per-install id sent in bridge hello (persisted in storage.local). */
let instanceId = null;

/** All jobs of the current worker life, keyed by internal job id. */
const jobs = new Map();
/** FIFO ids of jobs waiting for an execution slot. */
const queue = [];
/**
 * Active job slots, keyed by job id. Each active slot leases at most one owned
 * Gemini tab. A released slot whose runner is still finishing tab work stays
 * here until the runner exits so its tab is not reused under an in-flight GA_RUN.
 */
const activeSlots = new Map();
/** Legacy compatibility alias: oldest active (non-released) job id, or null. */
let activeJobId = null;

/**
 * Owned tab pool, keyed by tab id. One pool window holds up to
 * MAX_TAB_POOL_SIZE tabs; each tab tracks its conversation for reply affinity.
 */
const tabPool = new Map();
let poolWindowId = null;
let poolGroupId = null;
let poolPersistChain = Promise.resolve();
let lastPersistedPool = "";
/** Serializes pool selection/creation without serializing tab preparation. */
let poolChain = Promise.resolve();
/** Per-tab preparation chains; distinct tabs prepare concurrently. */
const tabPrepareLocks = new Map();
/** Weak cache so attachment persistability is checked once per array. */
const persistableFilesCache = new WeakMap();

/** Effective settings (defaults merged with storage.sync). */
let settings = { ...SETTINGS_DEFAULTS };

/** Small UI-facing facts mirrored into every state snapshot. */
const uiState = {
  bridgeId: null,
  tabId: null,
  groupId: null,
  url: null,
  geminiStatus: "unknown",
  // null = not probed yet; true/false comes from the last GA_PING health.
  taskAvailable: null,
  lastResult: null,
  lastError: null,
};

/** Session counters shown in the UI. */
const counts = { done: 0 };

/** Open side-panel / extension ports. */
const ports = new Set();
/** Conversation id -> {url, updatedAt}, persisted in storage.local. */
let conversationCache = {};
/**
 * requestId -> {id, at} for terminal runtimes evicted from `jobs`. The job
 * record itself stays in the durable store and is rehydrated on demand.
 */
const evictedJobRefs = new Map();
/** One-shot waiters for tab load completion, keyed by tab id. */
const pendingTabWaits = new Map();
/** One-shot waiters for gemini.result calls, keyed by job id. */
const resultWaiters = new Map();
/** Serializes queue mutation work (dispatch, cancel, finalize). */
let dispatchChain = Promise.resolve();
/** True while storage reconciliation runs; dispatch waits for it. */
let reconciling = false;
/** Backoff counter for native-bridge reconnects. */
let bridgeReconnectAttempt = 0;
/** Last sanitized error text for diagnostics. */
let lastErrorText = null;
/** Incrementing suffix for internal reducer event ids. */
let internalEventCounter = 0;

// Media capture state (in-memory, bounded by the capture deadline):
/** Active capture session from lib/media.js, or null. */
let mediaCapture = null;
/** Pending GA_MEDIA_WAIT responder, or null. */
let mediaWaiter = null;
/** Cancel handle for the active capture deadline. */
let mediaDeadlineCancel = null;
/** Cancel handle for the one-shot URL-fallback timer. */
let mediaFallbackCancel = null;
/** captureToken:slotIndex keys already attempted by the URL fallback. */
const mediaFallbackAttempted = new Set();
/** Blob object-URL leases keyed by download id: {offscreenId, url, slotIndex}. */
const blobLeases = new Map();
/** Offscreen blob metadata keyed by download id: {sha256, width, height, mime, bytes}. */
const blobMeta = new Map();
/** Serializes offscreen document create/close. */
let offscreenChain = Promise.resolve();
/** Whether the offscreen document is believed to be open. */
let offscreenOpen = false;
/** Outstanding blob object URLs; the document closes at zero. */
let offscreenLeases = 0;
/** Base64 bytes accepted for blob materialization in the active capture. */
let mediaBlobBytes = 0;

// ---------------------------------------------------------------------------
// Synchronous listener registration (MV3 requirement)
// ---------------------------------------------------------------------------

runtime.onInstalled.addListener((details) => {
  void ensureReady().then(() => handleInstalled(details)).catch(recordError);
});
runtime.onStartup.addListener(() => {
  void ensureReady().then(() => handleStartup()).catch(recordError);
});
runtime.onMessage.addListener(handleRuntimeMessage);
runtime.onConnect.addListener(handleConnect);

alarmsApi.onAlarm.addListener((alarm) => {
  void handleAlarm(alarm).catch(recordError);
});

tabsApi.onRemoved.addListener((tabId, removeInfo) => {
  handleTabRemoved(tabId, removeInfo);
});
tabsApi.onUpdated.addListener((tabId, changeInfo, tab) => {
  handleTabUpdated(tabId, changeInfo, tab);
});
tabsApi.onActivated.addListener((info) => {
  void handleTabActivated(info).catch(recordError);
});

if (downloadsApi?.onDeterminingFilename) {
  // Strict pass-through unless a capture session claims the download. The
  // browser requires suggest() to be called exactly once, synchronously: an
  // unmatched user download is never rerouted, renamed or cancelled, and a
  // capture failure can never swallow it either.
  downloadsApi.onDeterminingFilename.addListener((item, suggest) => {
    let suggestion = null;
    try {
      const claimed = mediaCapture?.claim(item) ?? { claimed: false };
      if (claimed.claimed && claimed.suggestion) suggestion = claimed.suggestion;
    } catch (error) {
      recordError(error);
    }
    try {
      if (suggestion) suggest(suggestion);
      else suggest();
    } catch {
      // The browser may already have finalized this download.
    }
  });
}

if (downloadsApi?.onChanged) {
  downloadsApi.onChanged.addListener((delta) => {
    void handleDownloadChanged(delta).catch(recordError);
  });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function now() {
  return Date.now();
}

function errorText(error) {
  if (error === null || error === undefined) return "unknown_error";
  if (typeof error === "string") return error;
  const code = typeof error.code === "string" && error.code.length > 0 ? error.code : null;
  const message =
    typeof error.message === "string" && error.message.length > 0 ? error.message : String(error);
  return code === null ? message : `${code}: ${message}`;
}

/** Record a sanitized error for diagnostics. Never throws. */
function recordError(error) {
  const text = truncateUtf8(sanitizeText(errorText(error)), 300).text;
  lastErrorText = text;
  uiState.lastError = text;
  try {
    console.error("[gemini-advice]", text);
  } catch {
    // console may be absent in a minimal test runtime
  }
}

/** Typed error raised by this worker with a stable short code. */
class BackgroundError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "BackgroundError";
    this.code = typeof code === "string" && code.length > 0 ? code : "internal_error";
  }
}

function clampInteger(value, min, max, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Single-line, control-stripped, byte-capped preview text. */
function previewText(value, maxBytes) {
  if (typeof value !== "string" || value.length === 0) return "";
  const clean = sanitizeText(value).replace(/\s+/g, " ").trim();
  return truncateUtf8(clean, maxBytes).text;
}

function shortUrl(url) {
  if (typeof url !== "string" || url.length === 0) return "";
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return truncateUtf8(`${parsed.hostname}${path}`, 120).text;
  } catch {
    return "";
  }
}

/** Random url-safe id from the platform CSPRNG. */
function randomId(bytes = 8) {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    const raw = cryptoApi.getRandomValues(new Uint8Array(bytes));
    let out = "";
    for (const byte of raw) out += byte.toString(16).padStart(2, "0");
    return out;
  }
  // No insecure product path exists: without a CSPRNG, refuse.
  throw new BackgroundError("internal_error", "a secure random source is unavailable");
}

async function hashPrompt(parts) {
  const text = [parts.method ?? "", parts.conversationId ?? "", parts.prompt ?? ""].join("\u0000");
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && cryptoApi.subtle && typeof TextEncoder === "function") {
    const digest = await cryptoApi.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Deterministic non-cryptographic fallback for contexts without SubtleCrypto.
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv:${hash.toString(16)}`;
}

function conversationIdFromUrl(url) {
  if (!isGeminiUrl(url)) return null;
  try {
    const match = /^\/app\/([A-Za-z0-9_-]+)\/?$/.exec(new URL(url).pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function isAppRoot(url) {
  if (!isGeminiUrl(url)) return false;
  try {
    const path = new URL(url).pathname;
    return path === "/app" || path === "/app/";
  } catch {
    return false;
  }
}

function mapProtocolState(state) {
  return canonicalProtocolState(state);
}

/** Internal job method names are canonical; persisted records may be either. */
function canonicalJobMethod(value) {
  if (value === "reply" || value === "gemini.reply") return "reply";
  if (value === "task" || value === "gemini.task") return "task";
  return "ask";
}

const ERROR_CODE_ALIASES = Object.freeze({
  timed_out: "timeout",
  timeout: "timeout",
  cancel: "cancelled",
  cancelled: "cancelled",
  tab_closed: "tab_missing",
  tab_gone: "tab_missing",
  tab_missing: "tab_missing",
  no_tab: "tab_missing",
  conversation_not_found: "conversation_not_found",
  extension_state_lost: "extension_state_lost",
  ambiguous_submit: "ambiguous_submit",
  rate_limited: "rate_limited",
  captcha_required: "captcha_required",
  login_required: "login_required",
  approval_required: "approval_required",
  busy: "busy",
  bad_request: "bad_request",
  protocol_mismatch: "protocol_mismatch",
  input_rejected: "input_rejected",
  editor_not_found: "editor_not_found",
  attachment_unsupported: "attachment_unsupported",
  task_unsupported: "task_unsupported",
  tool_unavailable: "bad_request",
  bridge_down: "bridge_down",
  extension_disconnected: "extension_disconnected",
  gemini_error: "gemini_error",
  internal_error: "internal_error",
  // Content-local codes from gemini-isolated.js.
  temporary_chat_requires_new_chat: "bad_request",
  mode_unavailable: "bad_request",
  attachment_rejected: "attachment_unsupported",
  requires_action: "approval_required",
  needs_user: "approval_required",
});

function mapErrorCode(code) {
  if (typeof code === "string" && isKnownErrorCode(code)) return code;
  if (typeof code === "string" && ERROR_CODE_ALIASES[code]) return ERROR_CODE_ALIASES[code];
  return "gemini_error";
}

/** Promise-or-callback wrapper for chrome.* APIs; never leaves a call hanging. */
function callApi(target, method, ...args) {
  return new Promise((resolve, reject) => {
    if (!target || typeof target[method] !== "function") {
      reject(new Error(`${method} is unavailable`));
      return;
    }
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const callback = (value) => {
      const lastError = runtime?.lastError ?? null;
      if (lastError) settle(reject, new Error(lastError.message ?? String(lastError)));
      else settle(resolve, value);
    };
    let returned;
    try {
      returned = target[method](...args, callback);
    } catch (error) {
      settle(reject, error);
      return;
    }
    if (returned && typeof returned.then === "function") {
      returned.then(
        (value) => settle(resolve, value),
        (error) => settle(reject, error),
      );
    }
  });
}

async function localGet(keys) {
  return (await callApi(api.storage.local, "get", keys)) ?? {};
}

async function localSet(items) {
  await callApi(api.storage.local, "set", items);
}

async function localRemove(keys) {
  await callApi(api.storage.local, "remove", keys);
}

async function readTab(tabId) {
  try {
    return (await callApi(tabsApi, "get", tabId)) ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Initialization and reconciliation
// ---------------------------------------------------------------------------

/** Resolve once per worker life; safe to call from any listener. */
function ensureReady() {
  if (initPromise === null) {
    initPromise = initialize().catch((error) => {
      recordError(error);
      // Do not cache the rejection for the whole worker life: the next event
      // retries setup instead of every handler failing forever.
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

async function initialize() {
  store = createJobStore({
    storageLocal: api.storage.local,
    storageSession: api.storage.session,
    storageSync: api.storage.sync,
    indexedDBFactory: globalThis.indexedDB,
    now: Date.now,
  });

  try {
    await store.setAccessLevel("TRUSTED_CONTEXTS");
  } catch (error) {
    recordError(error);
  }

  settings = normalizeSettings(await store.getSettings(SETTINGS_DEFAULTS).catch(() => SETTINGS_DEFAULTS));

  const storedCounts = await localGet(COUNTS_KEY).catch(() => ({}));
  if (isObject(storedCounts[COUNTS_KEY]) && Number.isFinite(storedCounts[COUNTS_KEY].done)) {
    counts.done = Math.max(0, Math.trunc(storedCounts[COUNTS_KEY].done));
  }

  const storedConversations = await localGet(CONVERSATIONS_KEY).catch(() => ({}));
  const rawConversations = storedConversations[CONVERSATIONS_KEY];
  conversationCache = normalizeConversationCache(rawConversations);
  if (
    isObject(rawConversations) &&
    Object.keys(rawConversations).length !== Object.keys(conversationCache).length
  ) {
    // Rewrite oversized/invalid persisted state once, trimmed.
    void persistConversations();
  }

  watchdog = createWatchdog({
    alarms: alarmsApi,
    namespace: "watchdog",
    onUnknownAlarm: (name) => {
      void handleUnknownAlarm(name);
    },
    onError: (error) => recordError(error),
  });

  await reconcileFromStorage();

  instanceId = await getOrCreateInstanceId();

  bridge = createNativeBridge({
    runtime,
    hostName: NATIVE_HOST_NAME,
    extensionVersion: EXTENSION_VERSION,
    instanceId,
    // The host has already settled a request when it forwards a cancel; free
    // the inbound slot before the async cancel handler runs so an immediate
    // gemini.result is not rejected as busy.
    releaseOnCancel: true,
    callbacks: {
      onRequest: (frame) => {
        void handleBridgeRequest(frame).catch(recordError);
      },
      onCancel: (frame) => {
        void handleBridgeCancel(frame).catch(recordError);
      },
      onAck: (frame) => {
        void handleBridgeAck(frame).catch(recordError);
      },
      onError: (frame) => {
        void handleBridgeErrorFrame(frame).catch(recordError);
      },
      onWelcome: (frame) => {
        handleBridgeWelcome(frame);
      },
      onDisconnect: (info) => {
        handleBridgeDisconnect(info);
      },
    },
    onStateChange: (detail) => {
      if (detail.state === "connected" || detail.state === "disconnected") {
        broadcast();
      }
    },
    getInflight: () => {
      const ids = new Set();
      for (const rt of jobs.values()) {
        if (!rt.requestClosed && !isTerminal(rt.machine.state)) ids.add(rt.requestId);
        if (
          rt.approvalRequest &&
          rt.approvalRequest.requestId &&
          !rt.approvalRequest.responded &&
          !rt.approvalRequest.cancelled
        ) {
          ids.add(rt.approvalRequest.requestId);
        }
      }
      for (const waiters of resultWaiters.values()) {
        for (const waiter of waiters) {
          if (!waiter.settled && typeof waiter.requestId === "string") ids.add(waiter.requestId);
        }
      }
      return [...ids];
    },
  });

  if (!settings.paused) dispatchNext();
  broadcast();
}

async function getOrCreateInstanceId() {
  const got = await localGet(INSTANCE_KEY).catch(() => ({}));
  if (typeof got[INSTANCE_KEY] === "string" && got[INSTANCE_KEY].length > 0) return got[INSTANCE_KEY];
  const id = `inst_${randomId(12)}`;
  await localSet({ [INSTANCE_KEY]: id }).catch(recordError);
  return id;
}

/**
 * Rebuild memory from storage.local after a worker restart.
 *
 * Never resubmits a prompt: jobs that were still queued are re-queued, jobs that
 * may already have been clicked are only reattached when the content script
 * confirms it is still running them, and otherwise become ambiguous/failed
 * with a typed error. Parked and needs-user jobs are kept for reconciliation.
 */
async function reconcileFromStorage() {
  reconciling = true;
  try {
    let records = [];
    try {
      records = await store.listJobs({ includeTerminal: false, limit: 200 });
    } catch (error) {
      recordError(error);
    }
    records.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    for (const record of records) {
      const rt = hydrateJob(record);
      if (rt !== null && !jobs.has(rt.id)) {
        jobs.set(rt.id, rt);
        if (rt._budgetsMigrated === true) {
          delete rt._budgetsMigrated;
          await persistJob(rt);
        }
      }
    }

    await restoreTabPool();
    await refreshOwnedTab();

    for (const rt of [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)) {
      if (isTerminal(rt.machine.state)) continue;
      const state = rt.machine.state;

      // A click intent persisted before a worker death may or may not have
      // landed: it is never retried automatically.
      if (rt.approval !== null && rt.approval.state === "sending") {
        rt.approval = { ...rt.approval, state: "uncertain" };
        if (!rt.machine.flags.includes("approval_uncertain")) rt.machine.flags.push("approval_uncertain");
        await persistJob(rt);
      }

      // An approval that already reached the page may still have a live
      // observation session (for example waiting for Deep Research to
      // auto-start after a click). Reattach to that session instead of
      // detaching it; it will report the next state transition on its own.
      if (
        state === "needs_user" &&
        isObject(rt.approval) &&
        ["awaiting_start", "clicked", "already_running", "approved", "uncertain"].includes(rt.approval.state) &&
        (await tryReattachJob(rt))
      ) {
        await adoptReattachedJob(rt);
        await armPersistedDeadline(rt);
        continue;
      }

      // Attention jobs never hold the execution slot; a lingering content
      // session for the same job is detached without touching the page.
      if (state === "parked" || state === "needs_user") {
        await armPersistedDeadline(rt);
        void detachStaleContentSession(rt).catch(recordError);
        continue;
      }

      // A persisted run marker means GA_RUN may already have reached the tab.
      // It is never sent again: reattach only on positive evidence, else fail.
      if (rt.runState === RUN_STATES.SENDING || rt.runState === RUN_STATES.ACCEPTED || rt.contentAccepted === true) {
        const reattached = await tryReattachJob(rt);
        if (reattached) {
          await adoptReattachedJob(rt);
          await armPersistedDeadline(rt);
          continue;
        }
        await queueJobEvent(rt, {
          type: "fail",
          code: "extension_state_lost",
          definitive: true,
          reason: "worker_restart",
        });
        continue;
      }

      if (rt.runState === RUN_STATES.PREPARED) {
        // The send had not started yet, so re-queueing cannot duplicate a click.
        rt.runState = null;
        rt.machine.state = "queued";
        rt.machine.lastActivityAt = now();
        await persistJob(rt);
        if (!queue.includes(rt.id)) queue.push(rt.id);
        continue;
      }

      if (state === "queued" || state === "needs_tab") {
        if (!queue.includes(rt.id)) queue.push(rt.id);
        continue;
      }
      if (state === "ambiguous") {
        await armPersistedDeadline(rt);
        continue;
      }

      const reattached = await tryReattachJob(rt);
      if (reattached) {
        await adoptReattachedJob(rt);
        await armPersistedDeadline(rt);
        continue;
      }

      // No positive evidence that the turn is alive. Never resend user text.
      if (rt.machine.submitIntent === null && rt.machine.acceptedAt === null) {
        // The click could not have happened yet (write-ahead intent is
        // persisted before the click), so re-queueing is safe.
        rt.machine.state = "queued";
        rt.machine.lastActivityAt = now();
        await persistJob(rt);
        if (!queue.includes(rt.id)) queue.push(rt.id);
      } else {
        await queueJobEvent(rt, {
          type: "fail",
          code: "extension_state_lost",
          definitive: true,
          reason: "worker_restart",
        });
      }
    }

    // Opportunistic retention; never blocks startup.
    void store
      .prune({ maxRecords: 500, maxAgeMs: 7 * 24 * 60 * 60 * 1000 })
      .catch(() => {});
    void store.pruneOutbox({}).catch(() => {});
  } finally {
    reconciling = false;
  }
}

async function refreshOwnedTab() {
  try {
    if (Number.isInteger(uiState.tabId) && tabPool.has(uiState.tabId)) {
      const entry = tabPool.get(uiState.tabId);
      const tab = await readTab(entry.tabId);
      if (tab !== null) {
        updatePoolEntryFromTab(tab, { groupId: entry.groupId });
      } else {
        tabPool.delete(entry.tabId);
        syncActiveAlias();
      }
      return;
    }
    if (tabPool.size > 0) {
      syncActiveAlias();
      return;
    }
    const snapshot = await getTabState({
      api,
      tabId: Number.isInteger(uiState.tabId) ? uiState.tabId : undefined,
      groupId: Number.isInteger(uiState.groupId) ? uiState.groupId : undefined,
    });
    if (snapshot.exists) {
      uiState.tabId = snapshot.tabId ?? uiState.tabId;
      uiState.groupId = snapshot.groupId ?? uiState.groupId;
      uiState.url = snapshot.url ?? null;
      updateGeminiStatusFromUrl(uiState.url);
    } else if (uiState.tabId !== null) {
      uiState.tabId = null;
      uiState.groupId = null;
      uiState.url = null;
      uiState.geminiStatus = "unknown";
    }
  } catch (error) {
    recordError(error);
  }
}

async function tryReattachJob(rt) {
  if (!Number.isInteger(rt.tabId)) return false;
  const tab = await readTab(rt.tabId);
  if (tab === null || !isGeminiUrl(tab.url)) return false;
  const response = await tabSend(
    rt.tabId,
    { type: "GA_PING" },
    { name: `ping:${rt.id}`, timeoutMs: TAB_PING_TIMEOUT_MS },
  );
  const health = isObject(response?.health) ? response.health : null;
  if (response?.ok === true && health !== null && health.activeJobId === rt.id) {
    noteTabHealth(rt.tabId, health);
    rt.contentAccepted = true;
    rt.runState = RUN_STATES.ACCEPTED;
    // Conservative write-ahead: the content job is live, so a click may
    // already have happened even if the "submitted" event was lost.
    await ensureSubmitIntentRecorded(rt);
    return true;
  }
  return false;
}

/** Rebuild a leased pool tab + active slot for a job reattached on wake. */
async function adoptReattachedJob(rt) {
  if (!Number.isInteger(rt.tabId)) return;
  const tab = await readTab(rt.tabId);
  if (tab !== null) {
    const entry = registerTabPoolEntry(tab, { state: "busy", leaseJobId: rt.id });
    if (entry && Number.isInteger(entry.groupId) && entry.groupId >= 0) {
      poolGroupId = entry.groupId;
    }
    if (Number.isInteger(entry?.windowId)) poolWindowId = entry.windowId;
  }
  if (!activeSlots.has(rt.id)) {
    activeSlots.set(rt.id, {
      jobId: rt.id,
      tabId: rt.tabId,
      lane: jobIsLongRunning(rt) ? "long" : "short",
      startedAt: rt.startedAt ?? now(),
      phase: "running",
      flowActive: false,
      released: false,
    });
  }
  rt.startedAt = rt.startedAt ?? now();
  syncActiveAlias();
  void persistPoolSession();
}

async function armPersistedDeadline(rt) {
  if (ensureLongJobBudgets(rt, { rebaseStale: false })) await persistJob(rt);
  const info = deadlineFor(rt.machine, now());
  if (info === null) return;
  const delay = info.at - now();
  if (delay <= 0) {
    await expireJobInternal(rt.id, info.kind);
    return;
  }
  armJobDeadline(rt, info.kind, delay);
}

function hydrateJob(record) {
  if (!isObject(record) || typeof record.id !== "string") return null;
  const machine = isObject(record.machine)
    ? record.machine
    : createInitialJob({
        id: record.id,
        prompt: typeof record.prompt === "string" ? record.prompt : "",
        method: record.method === "reply" ? "reply" : "ask",
        surface: record.surface === "task" ? "task" : "chat",
        createdAt: record.createdAt ?? 0,
      });
  const method = canonicalJobMethod(record.method);
  const bridgeScope = typeof record.bridgeScope === "string" ? record.bridgeScope : null;
  const surface = record.surface === "task" ? "task" : "chat";
  // A durable Task record restored from an older build may predate the
  // surface field on its machine; keep the two views aligned for deadlines.
  if (isObject(machine) && machine.surface !== "task" && surface === "task") machine.surface = "task";
  const rt = {
    id: record.id,
    requestId: typeof record.requestId === "string" ? record.requestId : record.id,
    // A durable record from before the scope existed gets a key that cannot
    // match any live bridge scope, so a reused wire id never matches it.
    requestKey:
      typeof record.requestKey === "string"
        ? record.requestKey
        : `${bridgeScope ?? "\u0000legacy"}\u0000${typeof record.requestId === "string" ? record.requestId : record.id}`,
    bridgeScope,
    method,
    surface,
    mode: typeof record.mode === "string" ? record.mode : "Auto",
    params: isObject(record.params) ? record.params : {},
    rawFiles: Array.isArray(record.rawFiles) ? record.rawFiles : [],
    promptHash: typeof record.promptHash === "string" ? record.promptHash : machine.promptHash ?? null,
    promptPreview: typeof record.promptPreview === "string" ? record.promptPreview : "",
    machine,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : machine.createdAt ?? 0,
    startedAt: typeof record.startedAt === "number" ? record.startedAt : null,
    tabId: Number.isInteger(record.tabId) ? record.tabId : machine.tabId ?? null,
    deadlineAt:
      typeof record.deadlineAt === "number"
        ? record.deadlineAt
        : (deadlineFor(machine, Date.now())?.at ?? null),
    lastSeq: Number.isInteger(record.lastSeq) ? record.lastSeq : 0,
    lastProgressState: null,
    lastContentState: typeof record.lastContentState === "string" ? record.lastContentState : null,
    requestClosed: record.requestClosed === true,
    deliverToBridge: record.deliverToBridge !== false,
    finalized: isTerminal(machine.state),
    contentAccepted: record.contentAccepted === true,
    runState: RUN_STATE_VALUES.has(record.runState) ? record.runState : null,
    runSentAt: typeof record.runSentAt === "number" ? record.runSentAt : null,
    contentError: isObject(record.contentError) ? record.contentError : null,
    contentApproval: isObject(record.contentApproval) ? record.contentApproval : null,
    contentTiming: isObject(record.contentTiming) ? record.contentTiming : null,
    approval: isObject(record.approval) ? record.approval : null,
    approvalHistory: Array.isArray(record.approvalHistory)
      ? record.approvalHistory.filter((entry) => isObject(entry)).slice(-MAX_APPROVAL_HISTORY)
      : [],
    approvalRequest: null,
    approvalControlInFlight: false,
    promptSoftCancel: null,
    cancelledSent: false,
    eventCounter: 0,
    journalSeq: 0,
    opChain: Promise.resolve(),
    outboxId: null,
    armedKinds: new Set(),
    armedTimers: new Map(),
  };
  // Old persisted jobs may carry a short chat ceiling even though their
  // persisted params/tools or surface make them long-running (Deep Research
  // or Task). Normalize once at hydration and mark the record for rewrite.
  if (ensureLongJobBudgets(rt, { rebaseStale: true })) {
    rt._budgetsMigrated = true;
  }
  return rt;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function normalizeSettings(raw) {
  const source = isObject(raw) ? raw : {};
  const limits = SETTINGS_LIMITS;
  const maxConcurrentJobs = clampInteger(
    source.maxConcurrentJobs ?? source.maxConcurrent,
    limits.maxConcurrentJobs.min,
    limits.maxConcurrentJobs.max,
    SETTINGS_DEFAULTS.maxConcurrentJobs,
  );
  return {
    paused: source.paused === true,
    defaultWaitMs: clampInteger(
      source.defaultWaitMs,
      limits.defaultWaitMs.min,
      limits.defaultWaitMs.max,
      SETTINGS_DEFAULTS.defaultWaitMs,
    ),
    settleMs: clampInteger(
      source.settleMs,
      limits.settleMs.min,
      limits.settleMs.max,
      SETTINGS_DEFAULTS.settleMs,
    ),
    surface: SURFACE_VALUES.includes(source.surface) ? source.surface : SETTINGS_DEFAULTS.surface,
    captureMedia: source.captureMedia === true,
    maxConcurrentJobs,
    maxConcurrentLongJobs: clampInteger(
      source.maxConcurrentLongJobs,
      limits.maxConcurrentLongJobs.min,
      maxConcurrentJobs,
      Math.min(SETTINGS_DEFAULTS.maxConcurrentLongJobs, maxConcurrentJobs),
    ),
  };
}

function serializeSettingsOf(value) {
  return { ...(isObject(value) ? value : settings) };
}

function serializeSettings() {
  return serializeSettingsOf(settings);
}

async function saveSettingsPatch(patch) {
  if (!isObject(patch)) return { ok: false, error: "invalid_settings" };
  const normalizedPatch = { ...patch };
  if (
    normalizedPatch.maxConcurrent !== undefined &&
    normalizedPatch.maxConcurrentJobs === undefined
  ) {
    normalizedPatch.maxConcurrentJobs = normalizedPatch.maxConcurrent;
  }
  delete normalizedPatch.maxConcurrent;
  const merged = normalizeSettings({ ...settings, ...normalizedPatch });
  const previous = settings;
  const wasPaused = previous.paused;
  try {
    await store.saveSettings(serializeSettingsOf(merged));
  } catch (error) {
    recordError(error);
    // The in-memory view must not diverge from what is durably stored.
    settings = previous;
    return { ok: false, error: errorText(error) };
  }
  settings = merged;
  broadcast({ settingsChanged: true });
  if (!settings.paused) dispatchNext();
  if (settings.maxConcurrentJobs < previous.maxConcurrentJobs) void shrinkIdlePoolTabs();
  void wasPaused;
  return { ok: true, settings: serializeSettings(), state: snapshotState() };
}

async function setPaused(paused) {
  return saveSettingsPatch({ paused: paused === true });
}

// ---------------------------------------------------------------------------
// UI state snapshot and broadcasting
// ---------------------------------------------------------------------------

function jobSummary(rt) {
  return {
    id: rt.id,
    state: mapProtocolState(rt.machine.state),
    promptPreview: rt.promptPreview,
    createdAt: rt.createdAt,
    startedAt: rt.startedAt ?? undefined,
    surface: rt.surface,
  };
}

function compareSlotOrder(a, b) {
  const at = a.slot.startedAt ?? jobs.get(a.id)?.createdAt ?? 0;
  const bt = b.slot.startedAt ?? jobs.get(b.id)?.createdAt ?? 0;
  if (at !== bt) return at - bt;
  const ac = jobs.get(a.id)?.createdAt ?? 0;
  const bc = jobs.get(b.id)?.createdAt ?? 0;
  if (ac !== bc) return ac - bc;
  return String(a.id).localeCompare(String(b.id));
}

function activeSlotEntries({ includeReleased = false } = {}) {
  const entries = [];
  for (const [id, slot] of activeSlots) {
    if (!includeReleased && slot.released) continue;
    const rt = jobs.get(id);
    if (!rt) continue;
    entries.push({ id, rt, slot });
  }
  entries.sort(compareSlotOrder);
  return entries;
}

function activeJobAlias() {
  return activeSlotEntries()[0]?.id ?? null;
}

function activeJobSummary() {
  const alias = activeJobAlias();
  if (alias === null) return null;
  const rt = jobs.get(alias);
  return rt ? jobSummary(rt) : null;
}

function snapshotState() {
  const bridgeConnected = bridge !== null && bridge.connected === true;
  const tabOpen = Number.isInteger(uiState.tabId);
  const loginState =
    uiState.geminiStatus === "login_required" || uiState.geminiStatus === "captcha_required"
      ? uiState.geminiStatus
      : uiState.geminiStatus === "ready"
        ? "signed_in"
        : "unknown";
  const activeEntries = activeSlotEntries();
  const activeJobs = activeEntries.map(({ id, rt, slot }) => ({
    ...jobSummary(rt),
    tabId: Number.isInteger(slot.tabId) ? slot.tabId : undefined,
    lane: slot.lane,
  }));
  return {
    bridge: {
      connected: bridgeConnected,
      instanceId: instanceId ?? undefined,
      bridgeId: uiState.bridgeId ?? undefined,
    },
    tab: {
      ready: Number.isInteger(uiState.tabId) && isGeminiUrl(uiState.url),
      url: uiState.url ?? undefined,
      groupId: Number.isInteger(uiState.groupId) ? uiState.groupId : undefined,
      tabId: Number.isInteger(uiState.tabId) ? uiState.tabId : undefined,
    },
    tabs: [...tabPool.values()].map((entry) => ({
      tabId: entry.tabId,
      windowId: entry.windowId ?? undefined,
      groupId: Number.isInteger(entry.groupId) ? entry.groupId : undefined,
      url: entry.url ?? undefined,
      conversationId: entry.conversationId ?? undefined,
      state: entry.state,
      leaseJobId: entry.leaseJobId ?? undefined,
    })),
    gemini: { status: uiState.geminiStatus },
    queue: queue
      .map((id) => jobs.get(id))
      .filter((rt) => rt !== undefined)
      .map(jobSummary),
    activeJob: activeJobs[0] ?? null,
    activeJobs,
    paused: settings.paused,
    lastResult: uiState.lastResult,
    settings: serializeSettings(),
    capabilities: { taskAvailable: uiState.taskAvailable === true },
    counts: { queued: queue.length, active: activeJobs.length, done: counts.done },
    // Flat aliases consumed by the options page; the canonical fields above
    // are what the popup and side panel render.
    bridgeConnected,
    tabOpen,
    geminiTabOpen: tabOpen,
    signedIn: loginState === "signed_in" ? true : loginState === "unknown" ? null : false,
    loginState,
  };
}

function safePost(port, message) {
  try {
    port.postMessage(message);
  } catch {
    ports.delete(port);
  }
}

function isNoReceiverError(error) {
  const text = errorText(error);
  return /Receiving end does not exist|Could not establish connection|message port closed|The message port closed/i.test(
    text,
  );
}

function safeRuntimeSend(message) {
  if (runtime === null || typeof runtime.sendMessage !== "function") return;
  try {
    const returned = runtime.sendMessage(message);
    if (returned && typeof returned.then === "function") {
      returned.then(
        () => {},
        (error) => {
          if (!isNoReceiverError(error)) recordError(error);
        },
      );
    }
  } catch (error) {
    if (!isNoReceiverError(error)) recordError(error);
  }
}

/**
 * Push the current state to every UI surface with the compatible aliases the
 * popup, options page and side panel each understand.
 */
function broadcast({ settingsChanged = false } = {}) {
  let state;
  try {
    state = snapshotState();
  } catch (error) {
    recordError(error);
    return;
  }
  for (const port of [...ports]) safePost(port, { type: "STATE_PATCH", state });
  safeRuntimeSend({ type: "STATE_PATCH", state });
  safeRuntimeSend({ type: "STATE_UPDATE", state });
  safeRuntimeSend({ type: "STATE", state });
  if (settingsChanged) {
    const payload = { type: "SETTINGS_CHANGED", settings: serializeSettings() };
    for (const port of [...ports]) safePost(port, payload);
    safeRuntimeSend(payload);
  }
}

function updateLastResult(rt) {
  const answer = rt.machine.result?.answer ?? rt.machine.extraction?.answer ?? "";
  uiState.lastResult = {
    state: mapProtocolState(rt.machine.state),
    answerPreview: previewText(answer, 600),
    at: now(),
  };
}

function geminiStatusForUrl(url) {
  if (typeof url !== "string" || url.length === 0) return "unknown";
  if (/\/sorry\/|captcha/i.test(url)) return "captcha_required";
  if (/accounts\.google\.com|serviceLogin|\/signin/i.test(url)) return "login_required";
  return isGeminiUrl(url) ? "ready" : "unknown";
}

function updateGeminiStatusFromUrl(url) {
  uiState.geminiStatus = geminiStatusForUrl(url);
}

function registerTabPoolEntry(tab, overrides = {}) {
  if (!isObject(tab) || !Number.isInteger(tab.id) || tab.id < 0) return null;
  let entry = tabPool.get(tab.id);
  if (!entry) {
    entry = {
      tabId: tab.id,
      windowId: Number.isInteger(tab.windowId) ? tab.windowId : null,
      groupId: Number.isInteger(tab.groupId) && tab.groupId >= 0 ? tab.groupId : null,
      url: typeof tab.url === "string" ? tab.url : null,
      conversationId: conversationIdFromUrl(tab.url),
      geminiStatus: geminiStatusForUrl(tab.url),
      taskAvailable: null,
      leaseJobId: null,
      state: "idle",
      lastUsedAt: now(),
    };
    tabPool.set(tab.id, entry);
  }
  return updatePoolEntryFromTab(tab, overrides, entry);
}

function updatePoolEntryFromTab(tab, overrides = {}, existing = null) {
  if (!isObject(tab) || !Number.isInteger(tab.id) || tab.id < 0) return existing;
  const entry = existing ?? registerTabPoolEntry(tab);
  if (!entry) return null;
  if (Number.isInteger(tab.windowId)) entry.windowId = tab.windowId;
  if (Number.isInteger(tab.groupId) && tab.groupId >= 0) entry.groupId = tab.groupId;
  if (Number.isInteger(overrides.groupId) && overrides.groupId >= 0) entry.groupId = overrides.groupId;
  if (typeof tab.url === "string") {
    entry.url = tab.url;
    entry.conversationId = conversationIdFromUrl(tab.url);
    entry.geminiStatus = geminiStatusForUrl(tab.url);
  }
  if (overrides.conversationId !== undefined) entry.conversationId = overrides.conversationId;
  if (overrides.state !== undefined) entry.state = overrides.state;
  if (overrides.leaseJobId !== undefined) entry.leaseJobId = overrides.leaseJobId;
  if (overrides.url !== undefined) entry.url = overrides.url;
  if (tab.id === uiState.tabId || uiState.tabId === null) {
    if (uiState.tabId === null) uiState.tabId = tab.id;
    if (Number.isInteger(entry.groupId)) uiState.groupId = entry.groupId;
    if (typeof entry.url === "string") {
      uiState.url = entry.url;
      updateGeminiStatusFromUrl(entry.url);
    }
  }
  return entry;
}

function updateTabState(tab, overrides = {}) {
  if (!isObject(tab)) return null;
  const entry = registerTabPoolEntry(tab, overrides);
  if (entry && Number.isInteger(entry.windowId)) poolWindowId = entry.windowId;
  if (entry && Number.isInteger(entry.groupId) && entry.groupId >= 0) poolGroupId = entry.groupId;
  return entry;
}

/** Fold a content-script GA_PING health payload into this tab's state. */
function noteTabHealth(tabId, health) {
  if (!isObject(health)) return;
  const entry = Number.isInteger(tabId) ? tabPool.get(tabId) ?? null : null;
  if (entry && typeof health.url === "string" && health.url.length > 0) {
    entry.url = health.url;
    entry.conversationId = conversationIdFromUrl(health.url);
    entry.geminiStatus = geminiStatusForUrl(health.url);
  }
  if (entry && typeof health.taskAvailable === "boolean") entry.taskAvailable = health.taskAvailable;
  if (Number.isInteger(tabId) && tabId === uiState.tabId) {
    if (typeof health.taskAvailable === "boolean") uiState.taskAvailable = health.taskAvailable;
    if (typeof health.url === "string" && health.url.length > 0) {
      uiState.url = health.url;
      updateGeminiStatusFromUrl(health.url);
    }
  } else if (entry === null && Number.isInteger(tabId) && tabId === uiState.tabId) {
    if (typeof health.taskAvailable === "boolean") uiState.taskAvailable = health.taskAvailable;
    if (typeof health.url === "string" && health.url.length > 0) {
      uiState.url = health.url;
      updateGeminiStatusFromUrl(health.url);
    }
  }
}

// ---------------------------------------------------------------------------
// Durable job persistence
// ---------------------------------------------------------------------------

function jobRecord(rt) {
  const rawFiles = persistableFiles(rt.rawFiles);
  // Store attachment bytes once: when rawFiles carries them, strip the same
  // array from params so the record does not serialize every base64 payload
  // twice on each snapshot.
  let params = rt.params;
  if (rawFiles.length > 0 && isObject(rt.params)) {
    const { files: _files, attachments: _attachments, ...rest } = rt.params;
    params = rest;
  }
  return {
    id: rt.id,
    requestId: rt.requestId,
    requestKey: rt.requestKey ?? null,
    bridgeScope: rt.bridgeScope ?? null,
    method: rt.method,
    surface: rt.surface,
    mode: rt.mode,
    params,
    rawFiles,
    promptHash: rt.promptHash,
    promptPreview: rt.promptPreview,
    createdAt: rt.createdAt,
    startedAt: rt.startedAt ?? null,
    tabId: rt.tabId ?? null,
    deadlineAt: rt.deadlineAt ?? null,
    state: rt.machine.state,
    seq: rt.lastSeq,
    lastSeq: rt.lastSeq,
    lastContentState: rt.lastContentState ?? null,
    requestClosed: rt.requestClosed === true,
    deliverToBridge: rt.deliverToBridge !== false,
    contentAccepted: rt.contentAccepted === true,
    runState: rt.runState ?? null,
    runSentAt: rt.runSentAt ?? null,
    contentError: rt.contentError ?? null,
    contentApproval: rt.contentApproval ?? null,
    contentTiming: rt.contentTiming ?? null,
    approval: rt.approval ?? null,
    approvalHistory: Array.isArray(rt.approvalHistory)
      ? rt.approvalHistory.slice(-MAX_APPROVAL_HISTORY)
      : [],
    machine: rt.machine,
  };
}

/**
 * Attachments are base64 and can be huge. Persist them only while the record
 * stays small enough for storage.local; otherwise the job survives a restart
 * without them (they are never re-sent anyway). The serialized size is
 * cached per array because the same array is snapshotted several times before
 * GA_RUN releases it.
 */
function persistableFiles(files) {
  if (!Array.isArray(files) || files.length === 0) return [];
  if (persistableFilesCache.has(files)) return persistableFilesCache.get(files);
  let out = [];
  try {
    const text = JSON.stringify(files);
    if (typeof text === "string" && text.length <= 512 * 1024) out = files;
  } catch {
    out = [];
  }
  persistableFilesCache.set(files, out);
  return out;
}

async function persistJob(rt) {
  if (store === null) return;
  try {
    await store.saveJob(jobRecord(rt));
  } catch (error) {
    recordError(error);
  }
}

/** Best-effort event journal; IndexedDB absence must not break the worker. */
function journalEvent(rt, event) {
  if (store === null) return;
  const seq = rt.lastSeq > 0 ? rt.lastSeq : ++rt.journalSeq;
  void store
    .appendEvent({
      jobId: rt.id,
      seq,
      eventId: `${rt.id}:j:${++rt.journalSeq}`,
      type: typeof event?.type === "string" ? event.type : typeof event?.kind === "string" ? event.kind : "event",
      at: now(),
    })
    .catch(() => {});
}

async function persistCounts() {
  try {
    await localSet({ [COUNTS_KEY]: { done: counts.done } });
  } catch {
    // counters are cosmetic
  }
}

async function readSessionTab() {
  try {
    const value = await store.getSessionState(SESSION_TAB_KEY, null);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function poolSessionRecord() {
  const tabs = [...tabPool.values()]
    .filter((entry) => Number.isInteger(entry.tabId))
    .map((entry) => ({
      tabId: entry.tabId,
      windowId: Number.isInteger(entry.windowId) ? entry.windowId : null,
      groupId: Number.isInteger(entry.groupId) ? entry.groupId : null,
      conversationId: entry.conversationId ?? null,
      url: typeof entry.url === "string" ? entry.url : null,
    }));
  const primary =
    (Number.isInteger(uiState.tabId) && tabPool.has(uiState.tabId) ? tabPool.get(uiState.tabId) : null) ??
    tabPool.values().next().value ??
    null;
  return {
    tabId: primary ? primary.tabId : null,
    groupId: Number.isInteger(primary?.groupId) ? primary.groupId : Number.isInteger(poolGroupId) ? poolGroupId : null,
    windowId: Number.isInteger(poolWindowId)
      ? poolWindowId
      : Number.isInteger(primary?.windowId)
        ? primary.windowId
        : null,
    tabs,
  };
}

/** Persist the owned tab pool only when its serialized shape changed. */
function persistPoolSession({ force = false } = {}) {
  if (store === null) return Promise.resolve();
  const record = poolSessionRecord();
  if (record.tabs.length === 0 && !force) {
    if (lastPersistedPool === "") return Promise.resolve();
    lastPersistedPool = "";
    poolPersistChain = poolPersistChain
      .then(() => store.deleteSessionState(SESSION_TAB_KEY))
      .catch(() => {});
    return poolPersistChain;
  }
  let json = "";
  try {
    json = JSON.stringify(record);
  } catch {
    return Promise.resolve();
  }
  if (!force && json === lastPersistedPool) return Promise.resolve();
  lastPersistedPool = json;
  poolPersistChain = poolPersistChain
    .then(() => store.setSessionState(SESSION_TAB_KEY, record))
    .catch(() => {
      lastPersistedPool = "";
    });
  return poolPersistChain;
}

/** Compatibility wrapper for callers that lease/register one tab. */
async function persistSessionTab({ tabId, groupId, windowId } = {}) {
  if (Number.isInteger(tabId) && tabPool.has(tabId)) {
    const entry = tabPool.get(tabId);
    if (Number.isInteger(groupId) && groupId >= 0) entry.groupId = groupId;
    if (Number.isInteger(windowId)) entry.windowId = windowId;
  }
  await persistPoolSession();
}

async function restoreTabPool() {
  const session = await readSessionTab();
  let owned = [];
  try {
    owned = await getOwnedTabs({ api });
  } catch (error) {
    recordError(error);
  }
  const geminiOwned = owned.filter((tab) => isObject(tab) && Number.isInteger(tab.id) && isGeminiUrl(tab.url));
  const sessionWindowId = Number.isInteger(session?.windowId) ? session.windowId : null;
  let chosenWindow = null;
  if (sessionWindowId !== null && geminiOwned.some((tab) => tab.windowId === sessionWindowId)) {
    chosenWindow = sessionWindowId;
  } else if (geminiOwned.length > 0) {
    chosenWindow = Number.isInteger(geminiOwned[0].windowId) ? geminiOwned[0].windowId : null;
  }
  const savedById = new Map();
  for (const item of Array.isArray(session?.tabs) ? session.tabs : []) {
    if (isObject(item) && Number.isInteger(item.tabId)) savedById.set(item.tabId, item);
  }
  for (const tab of geminiOwned) {
    if (chosenWindow !== null && tab.windowId !== chosenWindow) continue;
    if (tabPool.size >= MAX_TAB_POOL_SIZE) break;
    const saved = savedById.get(tab.id) ?? null;
    const entry = registerTabPoolEntry(tab, {
      state: "idle",
      leaseJobId: null,
      conversationId:
        typeof saved?.conversationId === "string"
          ? saved.conversationId
          : conversationIdFromUrl(tab.url),
    });
    if (entry && Number.isInteger(entry.windowId)) poolWindowId = entry.windowId;
    if (entry && Number.isInteger(entry.groupId) && entry.groupId >= 0) poolGroupId = entry.groupId;
  }
  if (Number.isInteger(session?.groupId) && session.groupId >= 0 && poolGroupId === null) {
    poolGroupId = session.groupId;
  }
  if (Number.isInteger(session?.tabId) && tabPool.has(session.tabId)) {
    uiState.tabId = session.tabId;
  }
  syncActiveAlias();
}

// ---------------------------------------------------------------------------
// Slot / tab-pool helpers
// ---------------------------------------------------------------------------

function slotIsActive(rt) {
  if (!rt) return false;
  const slot = activeSlots.get(rt.id);
  return Boolean(slot && !slot.released);
}

function effectiveLongJobLimit() {
  const total = Math.max(1, settings.maxConcurrentJobs | 0);
  if (total <= 1) return 1;
  const configured = Math.max(1, settings.maxConcurrentLongJobs | 0);
  return Math.max(1, Math.min(configured, total - 1));
}

function isLongJob(rt) {
  return jobIsLongRunning(rt) || rt.method === "task";
}

function pickIdlePoolTab(rt) {
  const idle = [];
  for (const entry of tabPool.values()) {
    if (!Number.isInteger(entry.tabId)) continue;
    if (entry.leaseJobId !== null) continue;
    if (entry.state !== "idle") continue;
    idle.push(entry);
  }
  if (idle.length === 0) return null;
  const wantedConversation =
    rt.method === "reply" && typeof rt.machine?.conversationId === "string"
      ? rt.machine.conversationId
      : null;
  if (wantedConversation !== null) {
    const affinity = idle.find(
      (entry) =>
        entry.conversationId === wantedConversation ||
        (typeof entry.url === "string" && entry.url.includes(`/app/${wantedConversation}`)),
    );
    if (affinity) return affinity;
  }
  idle.sort((a, b) => {
    if (wantedConversation === null) {
      const aRoot = isAppRoot(a.url) ? 0 : 1;
      const bRoot = isAppRoot(b.url) ? 0 : 1;
      if (aRoot !== bRoot) return aRoot - bRoot;
    }
    const at = a.lastUsedAt ?? 0;
    const bt = b.lastUsedAt ?? 0;
    if (at !== bt) return at - bt;
    return a.tabId - b.tabId;
  });
  return idle[0] ?? null;
}

function enqueuePoolOp(fn) {
  const run = () => Promise.resolve().then(fn);
  const next = poolChain.then(run, run);
  poolChain = next.then(
    () => {},
    () => {},
  );
  return next;
}

function syncActiveAlias() {
  const best = activeSlotEntries()[0] ?? null;
  activeJobId = best ? best.id : null;
  let primaryTabId = null;
  if (best && Number.isInteger(best.slot.tabId) && tabPool.has(best.slot.tabId)) {
    primaryTabId = best.slot.tabId;
  }
  if (primaryTabId === null && Number.isInteger(uiState.tabId) && tabPool.has(uiState.tabId)) {
    primaryTabId = uiState.tabId;
  }
  if (primaryTabId === null) {
    for (const entry of tabPool.values()) {
      if (Number.isInteger(entry.tabId)) {
        primaryTabId = entry.tabId;
        break;
      }
    }
  }
  if (primaryTabId !== null) {
    const entry = tabPool.get(primaryTabId);
    uiState.tabId = primaryTabId;
    uiState.groupId = Number.isInteger(entry?.groupId) ? entry.groupId : uiState.groupId;
    uiState.url = typeof entry?.url === "string" ? entry.url : uiState.url;
    updateGeminiStatusFromUrl(uiState.url);
  } else if (activeSlots.size === 0) {
    uiState.tabId = null;
    uiState.groupId = null;
    uiState.url = null;
    uiState.geminiStatus = "unknown";
  }
}

function freeTabLease(tabId, jobId) {
  if (!Number.isInteger(tabId)) return;
  const entry = tabPool.get(tabId);
  if (!entry) return;
  if (entry.leaseJobId !== null && jobId !== undefined && entry.leaseJobId !== jobId) return;
  entry.leaseJobId = null;
  entry.state = "idle";
  entry.lastUsedAt = now();
  void persistPoolSession();
}

/**
 * Release one job's active slot (and tab lease). If the job's runner is still
 * inside tab preparation / GA_RUN / approval, keep the slot as a capacity
 * placeholder and drain the tab until that flow exits; the runner's finally
 * clears both. `quarantine` keeps the slot for an ambiguous job.
 */
function releaseJobSlot(rt, { quarantine = false } = {}) {
  const slot = activeSlots.get(rt.id);
  if (!slot) {
    syncActiveAlias();
    if (!settings.paused) dispatchNext();
    return;
  }
  if (quarantine) {
    syncActiveAlias();
    return;
  }
  slot.released = true;
  if (!slot.flowActive) {
    activeSlots.delete(rt.id);
    if (Number.isInteger(slot.tabId)) {
      const entry = tabPool.get(slot.tabId);
      if (entry && rt.machine?.conversationId) entry.conversationId = rt.machine.conversationId;
      freeTabLease(slot.tabId, rt.id);
    }
    syncActiveAlias();
    if (!settings.paused) dispatchNext();
    void shrinkIdlePoolTabs();
  } else {
    syncActiveAlias();
  }
}

async function shrinkIdlePoolTabs() {
  const maxTabs = Math.max(1, Math.min(MAX_TAB_POOL_SIZE, settings.maxConcurrentJobs | 0));
  const idle = [...tabPool.values()]
    .filter((entry) => entry.leaseJobId === null && entry.state === "idle")
    .sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
  let excess = tabPool.size - maxTabs;
  while (excess > 0 && idle.length > 0) {
    const entry = idle.shift();
    if (!entry || entry.leaseJobId !== null) continue;
    tabPool.delete(entry.tabId);
    excess -= 1;
    try {
      await closeOwnTab({ api, tabId: entry.tabId, windowId: entry.windowId });
    } catch {
      // The tab may already be gone; pool state is already updated.
    }
  }
  if (excess > 0 || tabPool.size === 0) {
    syncActiveAlias();
  } else {
    syncActiveAlias();
  }
  void persistPoolSession();
}

async function persistConversations() {
  try {
    await localSet({ [CONVERSATIONS_KEY]: conversationCache });
  } catch (error) {
    recordError(error);
  }
}

/** Keep only bounded metadata: a URL plus timestamps, never page content. */
function normalizeConversationEntry(entry) {
  if (!isObject(entry)) return null;
  const url =
    typeof entry.url === "string" && isGeminiUrl(entry.url)
      ? truncateUtf8(entry.url, 2048).text
      : null;
  if (url === null) return null;
  const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
  const createdAt = Number.isFinite(entry.createdAt) ? entry.createdAt : updatedAt;
  return { url, updatedAt, createdAt };
}

function normalizeConversationCache(raw) {
  const out = {};
  if (!isObject(raw)) return out;
  const entries = [];
  for (const [id, value] of Object.entries(raw)) {
    const entry = normalizeConversationEntry(value);
    if (entry !== null) entries.push([id, entry]);
  }
  entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
  for (const [id, entry] of entries.slice(0, MAX_CONVERSATIONS)) out[id] = entry;
  return out;
}

/** Drop the least recently used conversations; true when something went. */
function trimConversationCache() {
  const ids = Object.keys(conversationCache);
  if (ids.length <= MAX_CONVERSATIONS) return false;
  ids.sort((a, b) => (conversationCache[b]?.updatedAt ?? 0) - (conversationCache[a]?.updatedAt ?? 0));
  for (const id of ids.slice(MAX_CONVERSATIONS)) delete conversationCache[id];
  return true;
}

function rememberConversation(conversationId, conversationUrl) {
  if (typeof conversationId !== "string" || conversationId.length === 0) return;
  if (!isGeminiUrl(conversationUrl)) return;
  const previous = conversationCache[conversationId];
  conversationCache[conversationId] = {
    url: conversationUrl,
    updatedAt: now(),
    createdAt: previous?.createdAt ?? now(),
  };
  trimConversationCache();
  void persistConversations();
}

function lookupConversation(conversationId) {
  if (typeof conversationId !== "string" || conversationId.length === 0) return null;
  const entry = conversationCache[conversationId];
  return isObject(entry) && isGeminiUrl(entry.url) ? entry : null;
}

// ---------------------------------------------------------------------------
// Per-job event pipeline (serialized per job)
// ---------------------------------------------------------------------------

/**
 * Serialize one operation for a job. Returns the operation's own result;
 * failures propagate to the caller while the chain stays usable.
 */
function enqueueJobOp(rt, fn) {
  const run = () => Promise.resolve().then(fn);
  const next = (rt.opChain ?? Promise.resolve()).then(run, run);
  rt.opChain = next.then(
    () => {},
    () => {},
  );
  return next;
}

async function runJobEvent(rt, event) {
  if (rt.finalized && isTerminal(rt.machine.state)) return [];
  const ev = { ...event };
  if (ev.eventId === undefined) {
    internalEventCounter += 1;
    ev.eventId = `bg:${rt.id}:${internalEventCounter}`;
  }
  const reduced = reduceJob(rt.machine, ev, now());
  rt.machine = reduced.job;
  journalEvent(rt, ev);
  await applyEffects(rt, reduced.effects);
  await sendProgressFor(rt);
  return reduced.effects;
}

async function queueJobEvent(rt, event) {
  return enqueueJobOp(rt, async () => {
    await runJobEvent(rt, event);
    await settleIfNeeded(rt);
  });
}

/** Execute the pure reducer's effects that belong to the background. */
async function applyEffects(rt, effects) {
  let dirty = false;
  for (const effect of effects ?? []) {
    switch (effect.type) {
      case "persist_job":
      case "persist_submit_intent":
      case "persist_extract":
        dirty = true;
        break;
      case "arm_watchdog": {
        const delay = Number.isFinite(effect.at)
          ? effect.at - now()
          : Number.isFinite(effect.budgetMs)
            ? effect.budgetMs
            : TIMEOUTS.input;
        armJobDeadline(rt, effect.kind ?? "ceiling", delay);
        break;
      }
      case "disarm_watchdog":
        cancelJobDeadlines(rt);
        break;
      case "request_stop":
        await sendTabCancel(rt, "reducer_stop");
        break;
      case "persist_result":
      case "notify_bridge":
        // Delivered by settleIfNeeded() once the machine is terminal/attention.
        break;
      default:
        // click_send, click_regenerate, notify_* and similar are content/UI
        // concerns; the worker never clicks the page itself.
        break;
    }
  }
  if (dirty) await persistJob(rt);
}

async function sendProgressFor(rt) {
  const state = mapProtocolState(rt.machine.state);
  const detail = { job_state: rt.machine.state, surface: rt.surface, job_id: rt.id };
  if (!rt.requestClosed && state !== rt.lastProgressState) {
    const sent = safeBridgeSend(() =>
      bridge.sendProgress({
        id: rt.requestId,
        state,
        seq: rt.lastSeq,
        detail,
      }),
    );
    // Only remember the state once the bridge really saw it; a send attempted
    // before welcome must be retried on the next transition.
    if (sent) rt.lastProgressState = state;
  }
  // A second, explicit approval request has its own progress stream and its
  // own dedupe; the original request may already be closed.
  const approval = rt.approvalRequest;
  if (
    approval &&
    !approval.responded &&
    !approval.cancelled &&
    state !== approval.lastProgressState
  ) {
    const sent = safeBridgeSend(() =>
      bridge.sendProgress({ id: approval.requestId, state, seq: rt.lastSeq, detail }),
    );
    if (sent) approval.lastProgressState = state;
  }
}

function safeBridgeSend(send) {
  if (bridge === null || !bridge.connected || !bridge.welcomed) return false;
  try {
    send();
    return true;
  } catch (error) {
    recordError(error);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Watchdogs / deadlines
// ---------------------------------------------------------------------------

function armJobDeadline(rt, kind, delayMs) {
  cancelJobDeadlines(rt);
  const name = `job:${rt.id}:${kind}`;
  const delay = Math.max(250, Number.isFinite(delayMs) ? delayMs : TIMEOUTS.input);
  if (watchdog !== null) {
    try {
      watchdog.arm(name, delay, (info) => expireJobFromWatchdog(rt.id, kind, info), { alarm: true });
      rt.armedKinds.add(kind);
      return;
    } catch (error) {
      // The alarms backend can be unavailable; a plain one-shot timer is a
      // weaker (no worker-death backstop) but real deadline, not a dropped one.
      recordError(error);
    }
  }
  if (typeof globalThis.setTimeout === "function") {
    const timer = globalThis.setTimeout(() => {
      rt.armedTimers?.delete(kind);
      expireJobFromWatchdog(rt.id, kind, { kind, timer: true });
    }, delay);
    if (!rt.armedTimers) rt.armedTimers = new Map();
    rt.armedTimers.set(kind, timer);
  }
}

function cancelJobDeadlines(rt) {
  if (watchdog !== null) {
    for (const kind of [...rt.armedKinds]) {
      try {
        watchdog.cancel(`job:${rt.id}:${kind}`);
      } catch {
        // already fired or replaced
      }
    }
  }
  rt.armedKinds.clear();
  if (rt.armedTimers && rt.armedTimers.size > 0) {
    for (const timer of rt.armedTimers.values()) {
      try {
        globalThis.clearTimeout(timer);
      } catch {
        // best effort
      }
    }
    rt.armedTimers.clear();
  }
}

function expireJobFromWatchdog(jobId, kind, info) {
  void expireJob(jobId, kind, info).catch(recordError);
}

async function expireJob(jobId, kind, info) {
  await ensureReady();
  return expireJobInternal(jobId, kind, info);
}

async function expireJobInternal(jobId, kind) {
  const rt = jobs.get(jobId);
  if (!rt || rt.finalized || isTerminal(rt.machine.state)) return;
  if (ensureLongJobBudgets(rt, { rebaseStale: false })) await persistJob(rt);

  // A leftover alarm from an earlier phase must not terminate the current
  // one: only the job's actual deadline kind may expire it, and only when it
  // is really due (alarms can outlive a state change or a restart).
  const current = deadlineFor(rt.machine, now());
  if (current === null) return;
  if (typeof kind === "string" && kind !== current.kind) return;
  const remaining = current.at - now();
  if (remaining > DEADLINE_EARLY_TOLERANCE_MS) {
    armJobDeadline(rt, current.kind, remaining);
    return;
  }

  const wasActive = slotIsActive(rt);
  await queueJobEvent(rt, { type: "deadline", expired: true, reason: kind });

  const stateAfter = rt.machine.state;
  if (isTerminal(stateAfter) || stateAfter === "ambiguous") {
    // A parked server-side task keeps running; every other expiry stops the
    // page turn so the tab is free for the next job.
    await sendTabCancel(rt, `deadline:${kind}`);
  }
  if (wasActive && rt.machine.state === "ambiguous") {
    // Keep this job's slot quarantined until the ambiguous window reconciles.
    broadcast();
  }
}

async function handleUnknownAlarm(name) {
  await ensureReady();
  if (name === "bridge:reconnect") {
    await reconnectBridge();
    return;
  }
  const match = /^job:([^:]+):(.+)$/.exec(typeof name === "string" ? name : "");
  if (match) {
    await expireJobInternal(match[1], match[2]);
  }
}

async function handleAlarm(alarm) {
  await ensureReady();
  if (watchdog === null) return;
  const outcome = watchdog.handleAlarm(alarm);
  if (outcome && outcome.handled === false && outcome.reason === "not_watchdog_alarm") {
    // Not ours: ignore foreign alarms.
  }
}

// ---------------------------------------------------------------------------
// Tab orchestration
// ---------------------------------------------------------------------------

function tabSend(tabId, message, { name, timeoutMs }) {
  if (!Number.isInteger(tabId)) {
    return Promise.resolve({
      ok: false,
      error: { code: "tab_missing", message: "no Gemini tab is attached" },
    });
  }
  let sending;
  try {
    sending = callApi(tabsApi, "sendMessage", tabId, message);
  } catch (error) {
    return Promise.resolve({
      ok: false,
      transport: true,
      error: { code: classifyTabError(error), message: errorText(error) },
    });
  }
  return withWatchdogDeadline(sending, name, timeoutMs).then((outcome) => {
    if (outcome.timedOut) {
      return { ok: false, timedOut: true, error: { code: "timeout", message: "tab did not respond" } };
    }
    if (outcome.error) {
      return {
        ok: false,
        transport: true,
        error: { code: classifyTabError(outcome.error), message: errorText(outcome.error) },
      };
    }
    return isObject(outcome.value)
      ? outcome.value
      : { ok: false, error: { code: "internal_error", message: "empty tab response" } };
  });
}

function classifyTabError(error) {
  const text = errorText(error);
  if (/Receiving end does not exist|Could not establish connection|No tab with id|tab was closed/i.test(text)) {
    return "tab_missing";
  }
  return "internal_error";
}

/**
 * Race a promise against a one-shot watchdog deadline. Always resolves with
 * `{timedOut}|{value}|{error}` and never leaves an unhandled rejection.
 */
function withWatchdogDeadline(promise, name, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let cancel = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (typeof cancel === "function") {
        try {
          cancel();
        } catch {
          // already fired
        }
      }
      resolve(value);
    };

    if (watchdog !== null) {
      try {
        cancel = watchdog.scheduleShort(name, Math.max(1, timeoutMs), () => finish({ timedOut: true }));
      } catch {
        cancel = null;
      }
    }
    if (cancel === null && typeof globalThis.setTimeout === "function") {
      const timer = globalThis.setTimeout(() => finish({ timedOut: true }), Math.max(1, timeoutMs));
      cancel = () => globalThis.clearTimeout(timer);
    }
    Promise.resolve(promise).then(
      (value) => finish({ timedOut: false, value }),
      (error) => finish({ timedOut: false, error }),
    );
  });
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolvePromise) => {
    let settled = false;
    let cancel = null;
    let fallbackTimer = null;
    const waiter = {
      resolve: () => finish(null),
      reject: (error) => finish(error),
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (typeof cancel === "function") {
        try {
          cancel();
        } catch {
          // already fired
        }
      }
      if (fallbackTimer !== null) {
        try {
          globalThis.clearTimeout(fallbackTimer);
        } catch {
          // best effort
        }
        fallbackTimer = null;
      }
      if (pendingTabWaits.get(tabId) === waiter) pendingTabWaits.delete(tabId);
      resolvePromise(error);
    };
    pendingTabWaits.set(tabId, waiter);
    let armed = false;
    if (watchdog !== null) {
      try {
        cancel = watchdog.scheduleShort(`tab:${tabId}:load`, timeoutMs, () =>
          finish(new BackgroundError("timeout", "tab did not finish loading")),
        );
        armed = true;
      } catch {
        cancel = null;
      }
    }
    if (!armed && typeof globalThis.setTimeout === "function") {
      fallbackTimer = globalThis.setTimeout(() => {
        fallbackTimer = null;
        finish(new BackgroundError("timeout", "tab did not finish loading"));
      }, Math.max(1, timeoutMs));
    }
    // The tab may already be complete: onUpdated only reports future changes.
    void readTab(tabId)
      .then((tab) => {
        if (tab === null) finish(new BackgroundError("tab_missing", "tab was closed"));
        else if (tab.status === "complete") finish(null);
      })
      .catch(() => {});
  });
}

async function prepareTab(rt, slot) {
  const tabId = Number.isInteger(slot?.tabId) ? slot.tabId : rt.tabId;
  if (!Number.isInteger(tabId)) throw new BackgroundError("tab_missing", "no Gemini tab leased");
  if (!stillActive(rt)) return null;
  let tab = await readTab(tabId);
  if (tab === null) {
    if (tabPool.get(tabId)?.leaseJobId === rt.id) tabPool.delete(tabId);
    throw new BackgroundError("tab_missing", "the Gemini tab was closed");
  }
  const entry = tabPool.get(tabId) ?? registerTabPoolEntry(tab);
  if (entry) {
    if (Number.isInteger(tab.windowId)) entry.windowId = tab.windowId;
    if (Number.isInteger(tab.groupId) && tab.groupId >= 0) entry.groupId = tab.groupId;
  }
  if (!stillActive(rt)) return null;

  let targetUrl = null;
  if (rt.method === "reply") {
    const conversationId = rt.machine.conversationId;
    const conversation = lookupConversation(conversationId);
    const durableUrl = isGeminiUrl(rt.machine.conversationUrl) ? rt.machine.conversationUrl : null;
    targetUrl = conversation?.url ?? durableUrl;
    if (targetUrl === null) {
      throw new BackgroundError(
        "conversation_not_found",
        `conversation ${String(conversationId)} is not tracked`,
      );
    }
  } else if (!isAppRoot(tab.url)) {
    targetUrl = GEMINI_APP_URL;
  }

  if (targetUrl !== null && targetUrl !== tab.url) {
    try {
      tab = await navigateTab({ api, tabId: tab.id, url: targetUrl });
    } catch (error) {
      throw new BackgroundError("tab_missing", errorText(error));
    }
    if (!stillActive(rt)) return null;
    const error = await waitForTabComplete(tab.id, TIMEOUTS.input);
    if (error) throw error;
  } else if (typeof tab.status === "string" && tab.status !== "complete") {
    const error = await waitForTabComplete(tab.id, TIMEOUTS.input);
    if (error) throw error;
  }
  if (!stillActive(rt)) return null;

  const fresh = (await readTab(tab.id)) ?? tab;
  updateTabState(fresh, {
    conversationId: rt.method === "reply" ? rt.machine.conversationId : undefined,
  });
  if (!isGeminiUrl(fresh.url)) {
    const status = geminiStatusForUrl(fresh.url);
    if (entry) entry.geminiStatus = status;
    if (fresh.id === uiState.tabId) uiState.geminiStatus = status;
    const code = status === "captcha_required" ? "captcha_required" : "login_required";
    throw new BackgroundError(code, `Gemini tab shows ${shortUrl(fresh.url) || "another page"}`);
  }
  if (entry) entry.geminiStatus = "ready";
  // Probe health once before the run: it reports whether the Task toggle and
  // composer actually exist on this page (capability flags are never assumed).
  const health = await tabSend(
    fresh.id,
    { type: "GA_PING" },
    { name: `ping:${rt.id}:prepare`, timeoutMs: TAB_PING_TIMEOUT_MS },
  );
  if (health?.ok === true) noteTabHealth(fresh.id, health.health);
  await persistPoolSession();
  broadcast();
  return fresh;
}

function buildRunMessage(rt) {
  const prompt =
    typeof rt.params.prompt === "string" && rt.params.prompt.length > 0
      ? rt.params.prompt
      : typeof rt.params.message === "string"
        ? rt.params.message
        : "";
  const params = {
    prompt,
    context: typeof rt.params.context === "string" ? rt.params.context : "",
    mode: typeof rt.mode === "string" ? rt.mode.slice(0, 200) : "Auto",
    surface: rt.surface === "task" ? "task" : rt.surface === "auto" ? "auto" : "chat",
    // Extraction cap, not the preview cap: the preview is applied when the
    // result envelope is built, and the full answer is paged from the payload.
    maxAnswerBytes: MAX_EXTRACT_BYTES,
    // Options -> background -> content per job. Clamp again so a stale or
    // malformed persisted setting can never push the content driver out of
    // its own accepted range.
    settleMs: clampInteger(
      settings.settleMs,
      SETTINGS_LIMITS.settleMs.min,
      SETTINGS_LIMITS.settleMs.max,
      SETTINGS_DEFAULTS.settleMs,
    ),
  };
  if (Array.isArray(rt.params.tools) && rt.params.tools.length > 0) {
    params.tools = rt.params.tools.slice(0, 8);
  }
  if (Number.isFinite(rt.deadlineAt)) params.deadlineAt = rt.deadlineAt;
  if (rt.method === "reply") {
    params.conversation_id = rt.machine.conversationId ?? undefined;
    if (typeof rt.machine.conversationUrl === "string") params.conversation_url = rt.machine.conversationUrl;
  }
  if (Array.isArray(rt.rawFiles) && rt.rawFiles.length > 0) params.files = rt.rawFiles;
  if (rt.params.inlineText === true) params.inlineText = true;
  if (rt.params.captureMedia === true) params.captureMedia = true;
  return {
    type: "GA_RUN",
    jobId: rt.id,
    method: CONTENT_METHODS[rt.method] ?? CONTENT_METHODS.ask,
    params,
  };
}

/**
 * Drop the base64 attachment copies held by a runtime once GA_RUN has been
 * handed to the tab API. They are never re-sent and never appear in results.
 */
function releaseJobPayloads(rt) {
  if (!rt) return;
  rt.rawFiles = [];
  if (isObject(rt.params)) {
    try {
      delete rt.params.files;
      delete rt.params.attachments;
    } catch {
      // Frozen params: eviction still drops the whole runtime later.
    }
  }
}

/**
 * Send GA_RUN exactly once for this job. The caller persisted the write-ahead
 * run marker and SUBMIT_INTENT first, so every branch here is "never resend":
 * a rejected run is a definitive failure, a timeout is ambiguous.
 */
async function sendRun(rt) {
  const runMessage = buildRunMessage(rt);
  // The message holds its own reference to the attachment bytes; the runtime
  // never needs them again (GA_RUN is sent at most once and results carry no
  // attachment data). Dropping them keeps a long generation light.
  releaseJobPayloads(rt);
  const response = await tabSend(rt.tabId, runMessage, {
    name: `job:${rt.id}:send`,
    timeoutMs: TIMEOUTS.input,
  });
  if (rt.finalized || isTerminal(rt.machine.state)) return;
  if (response?.ok === true && response.accepted === true) {
    rt.contentAccepted = true;
    rt.runState = RUN_STATES.ACCEPTED;
    await persistJob(rt);
    return;
  }
  const error = isObject(response?.error) ? response.error : {};
  const code = mapErrorCode(
    typeof error.code === "string" ? error.code : response?.timedOut === true ? "timeout" : "internal_error",
  );
  rt.contentError = {
    code,
    message: previewText(
      typeof error.message === "string" ? error.message : "the content script did not accept the run",
      300,
    ),
    retryable: error.retryable === true || response?.timedOut === true || code === "timeout",
    detail: typeof error.activeJobId === "string" ? { activeJobId: error.activeJobId } : undefined,
  };
  if (response?.timedOut === true || code === "timeout" || response?.ok === true) {
    // The message may have been delivered: the click may have happened.
    rt.runState = RUN_STATES.SENDING;
    await persistJob(rt);
    await ensureSubmitIntentRecorded(rt);
    await queueJobEvent(rt, { type: "ambiguous", reason: "content_send_timeout" });
    return;
  }
  rt.runState = RUN_STATES.REJECTED;
  await persistJob(rt);
  await queueJobEvent(rt, {
    type: "fail",
    code,
    definitive: true,
    reason: "content_send_failed",
  });
}

async function sendTabCancel(rt, reason) {
  if (rt.cancelledSent) return;
  rt.cancelledSent = true;
  if (!Number.isInteger(rt.tabId)) return;
  await tabSend(
    rt.tabId,
    { type: "GA_CANCEL", jobId: rt.id, reason: truncateUtf8(String(reason ?? "cancelled"), 200).text },
    { name: `cancel:${rt.id}`, timeoutMs: 5000 },
  );
}

// ---------------------------------------------------------------------------
// Dispatch: bounded concurrent slots over a leased tab pool
// ---------------------------------------------------------------------------

function serializePrepareForTab(tabId, fn) {
  const key = Number.isInteger(tabId) ? tabId : 0;
  const previous = tabPrepareLocks.get(key) ?? Promise.resolve();
  const run = () => Promise.resolve().then(fn);
  const next = previous.then(run, run);
  const settled = next.then(
    () => {},
    () => {},
  );
  tabPrepareLocks.set(key, settled);
  settled.then(() => {
    if (tabPrepareLocks.get(key) === settled) tabPrepareLocks.delete(key);
  });
  return next;
}

function dispatchNext() {
  dispatchChain = dispatchChain
    .then(
      () => dispatchFill(),
      () => dispatchFill(),
    )
    .catch((error) => {
      recordError(error);
    });
  return dispatchChain;
}

function conversationLockedFor(rt) {
  const cid = rt.machine?.conversationId;
  if (typeof cid !== "string" || cid.length === 0) return false;
  for (const { id, rt: other } of activeSlotEntries({ includeReleased: false })) {
    if (id === rt.id) continue;
    if (other.machine?.conversationId === cid) return true;
  }
  // Also honor a leased tab whose URL/conversation affinity is already on
  // this conversation even if the other job has not persisted its id yet.
  for (const entry of tabPool.values()) {
    if (entry.leaseJobId === null || entry.leaseJobId === rt.id) continue;
    if (entry.conversationId === cid) return true;
    if (typeof entry.url === "string" && entry.url.includes(`/app/${cid}`)) return true;
  }
  return false;
}

function laneBlocked(rt) {
  if (conversationLockedFor(rt)) return true;
  if (rt.params?.captureMedia === true) {
    for (const { rt: other } of activeSlotEntries({ includeReleased: false })) {
      if (other.params?.captureMedia === true) return true;
    }
  }
  if (isLongJob(rt)) {
    let longActive = 0;
    for (const { rt: other } of activeSlotEntries({ includeReleased: false })) {
      if (isLongJob(other)) longActive += 1;
    }
    if (longActive >= effectiveLongJobLimit()) return true;
  }
  return false;
}

async function dispatchFill() {
  await ensureReady();
  if (reconciling) return;
  if (settings.paused) return;
  const limit = Math.max(1, Math.min(MAX_TAB_POOL_SIZE, settings.maxConcurrentJobs | 0));
  while (activeSlots.size < limit) {
    let chosenIndex = -1;
    for (let i = 0; i < queue.length; i += 1) {
      const id = queue[i];
      const rt = jobs.get(id);
      if (
        !rt ||
        rt.finalized ||
        isTerminal(rt.machine.state) ||
        (ATTENTION_STATES.has(rt.machine.state) && !rt.approvalRequest)
      ) {
        queue.splice(i, 1);
        i -= 1;
        continue;
      }
      if (activeSlots.has(id)) {
        queue.splice(i, 1);
        i -= 1;
        continue;
      }
      if (laneBlocked(rt)) continue;
      chosenIndex = i;
      break;
    }
    if (chosenIndex < 0) return;
    const jobId = queue.splice(chosenIndex, 1)[0];
    const rt = jobs.get(jobId);
    if (!rt) continue;
    const slot = {
      jobId: rt.id,
      tabId: null,
      lane: isLongJob(rt) ? "long" : "short",
      startedAt: now(),
      phase: "allocating",
      flowActive: false,
      released: false,
    };
    activeSlots.set(rt.id, slot);
    rt.startedAt = rt.startedAt ?? now();
    // Claim an idle tab synchronously so two slots never pick the same tab.
    const preferred = pickIdlePoolTab(rt);
    if (preferred) {
      preferred.leaseJobId = rt.id;
      preferred.state = "busy";
      preferred.lastUsedAt = now();
      slot.tabId = preferred.tabId;
      rt.tabId = preferred.tabId;
    }
    syncActiveAlias();
    broadcast();
    void runAssignedJob(rt, slot).catch(async (error) => {
      recordError(error);
      if (stillActive(rt)) {
        await queueJobEvent(rt, {
          type: "fail",
          code: mapErrorCode(error instanceof BackgroundError ? error.code : "internal_error"),
          definitive: true,
          reason: errorText(error),
        }).catch(recordError);
      }
    });
  }
}

// Must be called inside an enqueuePoolOp section (serialized pool mutation).
async function allocatePoolTabEntry(rt) {
  if (!stillActive(rt)) return null;
  let opened = null;
  try {
    opened = await openPoolTab({
      api,
      windowId: poolWindowId,
      groupId: poolGroupId,
      url: GEMINI_APP_URL,
    });
  } catch (error) {
    // If the pool window could not be created, fall back to the single-tab
    // ensure helper; register it so the scheduler still has a real tab.
    try {
      const ensured = await ensureGeminiTab({
        api,
        tabId: Number.isInteger(uiState.tabId) ? uiState.tabId : undefined,
        groupId: Number.isInteger(poolGroupId) ? poolGroupId : undefined,
        createIfMissing: true,
      });
      if (ensured?.tab) {
        opened = {
          tab: ensured.tab,
          windowId: ensured.windowId,
          groupId: ensured.groupId,
          created: true,
        };
      }
    } catch (fallbackError) {
      const code = fallbackError instanceof TabsError ? fallbackError.code : "tab_missing";
      throw new BackgroundError(code, errorText(fallbackError));
    }
  }
  if (!opened || !isObject(opened.tab) || !Number.isInteger(opened.tab.id)) {
    throw new BackgroundError("tab_missing", "could not open a Gemini tab");
  }
  if (Number.isInteger(opened.windowId)) poolWindowId = opened.windowId;
  if (Number.isInteger(opened.groupId) && opened.groupId >= 0) poolGroupId = opened.groupId;
  const entry = registerTabPoolEntry(opened.tab, {
    groupId: opened.groupId,
    state: "busy",
    leaseJobId: rt.id,
  });
  if (!entry) throw new BackgroundError("tab_missing", "could not register the Gemini tab");
  if (tabPool.size > MAX_TAB_POOL_SIZE) shrinkIdlePoolTabsSoon();
  return entry;
}

let shrinkTimer = null;
function shrinkIdlePoolTabsSoon() {
  if (shrinkTimer !== null) return;
  shrinkTimer = scheduleSoftTimer(250, () => {
    shrinkTimer = null;
    void shrinkIdlePoolTabs().catch(recordError);
  });
}

async function assignTabForSlot(rt, slot) {
  if (!stillActive(rt) || slot.released) return null;
  if (slot.tabId !== null) {
    const entry = tabPool.get(slot.tabId);
    if (entry) {
      entry.leaseJobId = rt.id;
      entry.state = "busy";
      rt.tabId = entry.tabId;
      syncActiveAlias();
      return entry;
    }
    slot.tabId = null;
  }
  return enqueuePoolOp(async () => {
    if (!stillActive(rt) || slot.released) return null;
    if (slot.tabId !== null) {
      const existing = tabPool.get(slot.tabId);
      if (existing) return existing;
      slot.tabId = null;
    }
    let entry = pickIdlePoolTab(rt);
    if (!entry) {
      try {
        entry = await allocatePoolTabEntry(rt);
      } catch (error) {
        throw error;
      }
    }
    if (!entry) throw new BackgroundError("tab_missing", "could not allocate a Gemini tab");
    if (!stillActive(rt) || slot.released) {
      // The slot was cancelled while the tab was being opened; keep the new
      // tab idle in the pool for the next job rather than leaking its lease.
      if (entry.leaseJobId === rt.id && entry.leaseJobId !== null) {
        entry.leaseJobId = null;
        entry.state = "idle";
        entry.lastUsedAt = now();
        void persistPoolSession();
      }
      return null;
    }
    entry.leaseJobId = rt.id;
    entry.state = "busy";
    entry.lastUsedAt = now();
    slot.tabId = entry.tabId;
    rt.tabId = entry.tabId;
    syncActiveAlias();
    void persistPoolSession();
    return entry;
  });
}

async function runAssignedJob(rt, slot) {
  slot.flowActive = true;
  try {
    if (rt.approvalRequest) {
      if (!stillActive(rt)) return;
      slot.phase = "approval";
      rt.approvalControlInFlight = true;
      // Bind the approval request to its own leased tab before any control
      // message; reply affinity prefers the conversation's idle tab.
      try {
        if (slot.tabId === null) {
          const entry = await assignTabForSlot(rt, slot);
          if (!entry) return;
        } else {
          rt.tabId = slot.tabId;
          const existing = tabPool.get(slot.tabId);
          if (existing) {
            existing.leaseJobId = rt.id;
            existing.state = "busy";
          }
        }
      } catch (error) {
        if (!stillActive(rt)) return;
        await respondApprovalError(rt, {
          code: mapErrorCode(error instanceof BackgroundError ? error.code : "tab_missing"),
          message: errorText(error),
          detail: { job_id: rt.id, state: mapProtocolState(rt.machine.state), retryable: true },
        });
        return;
      }
      broadcast();
      try {
        await runApproval(rt, slot);
      } catch (error) {
        await failApprovalRequest(rt, error);
      }
      return;
    }

    if (!stillActive(rt)) return;
    if (ensureLongJobBudgets(rt, { rebaseStale: false })) await persistJob(rt);
    rt.runState = RUN_STATES.PREPARED;
    await persistJob(rt);
    broadcast();
    if (!stillActive(rt)) return;

    armJobDeadline(rt, "input", PRE_SUBMIT_TIMEOUT_MS);

    const entry = await assignTabForSlot(rt, slot);
    if (!entry || !stillActive(rt)) return;
    const tabId = slot.tabId;
    rt.tabId = tabId;
    slot.phase = "preparing";

    try {
      const tabOutcome = await withWatchdogDeadline(
        serializePrepareForTab(tabId, () => prepareTab(rt, slot)),
        `job:${rt.id}:tab`,
        TIMEOUTS.input,
      );
      if (tabOutcome.timedOut) {
        if (!stillActive(rt)) return;
        await queueJobEvent(rt, {
          type: "fail",
          code: "timeout",
          definitive: true,
          reason: "tab_prepare_timeout",
        });
        return;
      }
      if (tabOutcome.error) throw tabOutcome.error;
      const tab = tabOutcome.value;
      if (!stillActive(rt) || !tab) return;
      rt.tabId = tab.id;

      // Write-ahead: the run marker and SUBMIT_INTENT are durable before
      // GA_RUN can reach the tab. applyEffects persists the submit intent, so
      // there is no second duplicate persist after runJobEvent.
      rt.runState = RUN_STATES.SENDING;
      rt.runSentAt = now();
      await persistJob(rt);
      await enqueueJobOp(rt, async () => {
        await runJobEvent(rt, {
          type: "submit_intent",
          tabId: tab.id,
          promptHash: rt.machine.promptHash ?? undefined,
        });
      });
      if (!stillActive(rt)) return;

      slot.phase = "sending";
      await sendRun(rt);
      slot.phase = "running";
    } catch (error) {
      if (!stillActive(rt)) return;
      const code = error instanceof BackgroundError ? error.code : "internal_error";
      await queueJobEvent(rt, {
        type: "fail",
        code: mapErrorCode(code),
        definitive: true,
        reason: errorText(error),
      });
    }
  } finally {
    slot.flowActive = false;
    if (slot.released) {
      if (activeSlots.get(rt.id) === slot) activeSlots.delete(rt.id);
      if (Number.isInteger(slot.tabId)) {
        const entry = tabPool.get(slot.tabId);
        if (entry && rt.machine?.conversationId) entry.conversationId = rt.machine.conversationId;
        freeTabLease(slot.tabId, rt.id);
      }
      syncActiveAlias();
      broadcast();
      if (!settings.paused) dispatchNext();
      void shrinkIdlePoolTabs();
    }
  }
}

function stillActive(rt) {
  const slot = activeSlots.get(rt.id);
  return (
    Boolean(slot && !slot.released) &&
    !rt.finalized &&
    !isTerminal(rt.machine.state) &&
    rt.machine.state !== "ambiguous"
  );
}

// ---------------------------------------------------------------------------
// Content-script events
// ---------------------------------------------------------------------------

async function handleContentEvent(message, sender) {
  await ensureReady();
  const jobId = typeof message?.jobId === "string" ? message.jobId : "";
  const rt = jobs.get(jobId);
  if (!rt) return { ok: true, ignored: "unknown_job" };
  if (!isObject(sender) || sender.id !== runtime.id) return { ok: false, error: "unauthorized_sender" };
  const senderTabId = sender?.tab?.id;
  if (!Number.isInteger(senderTabId) || !Number.isInteger(rt.tabId) || senderTabId !== rt.tabId) {
    return { ok: false, error: "wrong_tab" };
  }
  if (rt.finalized && isTerminal(rt.machine.state)) return { ok: true, ignored: "terminal" };
  const event = isObject(message.event) ? message.event : null;
  if (event === null || typeof event.kind !== "string") return { ok: false, error: "bad_event" };
  const seq = Number.isInteger(message.seq) && message.seq > 0 ? message.seq : null;

  return enqueueJobOp(rt, async () => {
    // Re-check inside the serialized op: two events can arrive concurrently.
    if (rt.finalized && isTerminal(rt.machine.state)) return { ok: true, ignored: "terminal" };
    if (seq !== null && seq <= rt.lastSeq) return { ok: true, duplicate: true };
    if (seq !== null) rt.lastSeq = seq;
    return processContentEvent(rt, event);
  }).catch((error) => {
    recordError(error);
    return { ok: false, error: errorText(error) };
  });
}

async function processContentEvent(rt, event) {
  journalEvent(rt, event);
  switch (event.kind) {
    case "state":
      return processContentState(rt, event);
    case "result":
      return processContentResult(rt, event);
    case "error":
      return processContentError(rt, event);
    default:
      return { ok: false, error: "unsupported_event" };
  }
}

/** Isolated state names that have a matching reducer stage. */
const CONTENT_STAGE_EVENTS = Object.freeze({
  accepted: "accepted",
  thinking: "thinking",
  streaming: "streaming",
  settling: "settling",
});

async function processContentState(rt, event) {
  const state = typeof event.state === "string" ? event.state : "";
  if (!state) return { ok: false, error: "bad_event" };
  rt.lastContentState = state;
  if (isTerminal(rt.machine.state)) return { ok: true, ignored: "terminal" };

  if (state === "submitted") {
    // Confirmation that the click happened. SUBMIT_INTENT is already
    // persisted before GA_RUN; this keeps the fallback for a lost record.
    await ensureSubmitIntentRecorded(rt);
    // Tighten the outer backstop now that the click is known: the content
    // driver's own acceptance check is 15 s.
    armJobDeadline(rt, "sendAcceptance", 20000);
    broadcast();
    return { ok: true };
  }

  const stage = CONTENT_STAGE_EVENTS[state] ?? null;
  if (stage === null) {
    // preparing/submitting/extracting/parked/complete/... are UI phases (or
    // hints): they never authorize completion and carry no answer.
    broadcast();
    return { ok: true };
  }
  if (stage === "thinking" || stage === "streaming") {
    const wasAttention = rt.machine.state === "needs_user" || rt.machine.state === "parked";
    // A positive start observed after GA_APPROVE (auto-start, or a Start that
    // enabled late) records the approval without a second click. It can also
    // be a genuine Deep Research auto-start after requires_action.
    await noteObservedApprovalStart(rt);
    if (
      wasAttention &&
      (rt.machine.state === "needs_user" || rt.machine.state === "parked")
    ) {
      // Tasks/flows still awaiting an explicit approval never leave attention
      // just because a UI state hint arrived.
      broadcast();
      return { ok: true, ignored: "attention" };
    }
  }
  await ensureSubmitIntentRecorded(rt);
  if (stage === "accepted") {
    // The isolated driver already verified positive acceptance evidence; the
    // reducer rejects an `accepted` event without it.
    await runJobEvent(rt, { type: "accepted", positive: true, evidence: { positive: true } });
  } else {
    await ensureAcceptedForContent(rt);
    await runJobEvent(rt, { type: stage });
  }
  broadcast();
  return { ok: true };
}

/** Record SUBMIT_INTENT once: from now on a timeout is ambiguous, not final. */
async function ensureSubmitIntentRecorded(rt) {
  if (rt.machine.submitIntent !== null) return;
  if (rt.machine.cancelRequested || isTerminal(rt.machine.state)) return;
  await runJobEvent(rt, {
    type: "submit_intent",
    tabId: Number.isInteger(rt.tabId) ? rt.tabId : undefined,
    promptHash: rt.machine.promptHash ?? undefined,
  });
}

/**
 * The isolated driver already verified positive acceptance evidence before it
 * emits accepted/thinking/streaming. Record that once so later stages are not
 * rejected as "before acceptance".
 */
async function ensureAcceptedForContent(rt) {
  if (rt.machine.acceptedAt !== null) return;
  if (rt.machine.cancelRequested || isTerminal(rt.machine.state)) return;
  if (rt.machine.submitIntent === null) return;
  if (rt.machine.state === "needs_user" || rt.machine.state === "parked") return;
  await runJobEvent(rt, { type: "accepted", positive: true, evidence: { positive: true } });
}

async function processContentResult(rt, event) {
  if (isTerminal(rt.machine.state)) return { ok: true, ignored: "terminal" };
  const result = isObject(event.result) ? event.result : {};

  noteConversationFromResult(rt, result);
  if (isObject(result.timing)) rt.contentTiming = result.timing;

  const answer = typeof result.answer === "string" ? result.answer : "";
  const citations = Array.isArray(result.citations) ? result.citations : [];
  const media = Array.isArray(result.media) ? result.media : [];
  let sanitizedAnswer = answer;
  if (answer.length > 0) {
    // Sanitize once; the full payload and the bounded machine copy both use
    // the same cleaned text. Start the IndexedDB write now and let it overlap
    // the reducer/terminal storage work; finalize waits for both before
    // resolving waiters or reporting the result.
    try {
      sanitizedAnswer = sanitizeMarkdown(answer, Number.MAX_SAFE_INTEGER).markdown;
    } catch (error) {
      recordError(error);
    }
    rt._payloadPromise = store === null
      ? Promise.resolve(null)
      : store
          .putPayload(rt.id, "answer", { text: sanitizedAnswer, chars: sanitizedAnswer.length })
          .then(() => sanitizedAnswer)
          .catch((error) => {
            recordError(error);
            if (!rt.machine.flags.includes("full_answer_unavailable")) {
              rt.machine.flags.push("full_answer_unavailable");
            }
            return null;
          });
  }
  if (answer.length > 0 || citations.length > 0 || media.length > 0) {
    const answerChars = Number.isInteger(result.answer_chars) ? result.answer_chars : answer.length;
    // The machine keeps a bounded copy; the full text is in the payload and
    // paged by gemini.result. The preview cap is applied per result envelope.
    const capped = truncateUtf8(sanitizedAnswer, HARD_RESULT_BYTES).text;
    await runJobEvent(rt, {
      type: "extract",
      answer: capped,
      answerChars,
      citations,
      media,
      complete: result.state === "complete",
    });
  }
  for (const flag of Array.isArray(result.flags) ? result.flags : []) {
    if (typeof flag === "string" && flag.length > 0 && !rt.machine.flags.includes(flag)) {
      rt.machine.flags.push(flag);
    }
  }

  const state = typeof result.state === "string" ? result.state : "partial";
  await ensureSubmitIntentRecorded(rt);
  if (state === "requires_action") {
    await applyRequiresAction(rt, result);
  } else {
    rt.contentApproval = null;
    const wasAttention = rt.machine.state === "needs_user" || rt.machine.state === "parked";
    if (state === "complete") {
      await ensureAcceptedForContent(rt);
      await runJobEvent(rt, {
        type: "completed",
        reason: "content_complete",
        reconciled: rt.contentAccepted === true,
      });
    } else {
      await ensureAcceptedForContent(rt);
      await runJobEvent(rt, { type: "partial", reason: partialReason(result) });
    }
    if (wasAttention) {
      // A terminal result proves any pending approval/auto-start resolved;
      // never leave stale attention metadata or approval flags on it.
      if (rt.machine.deepResearch?.needsApproval === true) {
        rt.machine.deepResearch.needsApproval = false;
        rt.machine.deepResearch.autoStarted = true;
        rt.machine.deepResearch.phase = "auto_started";
        if (rt.machine.deepResearch.approvedAt == null) {
          rt.machine.deepResearch.unapprovedAutoStart = true;
        }
      }
      if (rt.machine.task?.needsApproval === true) rt.machine.task.needsApproval = false;
      clearAttentionMetadata(rt);
      syncPostAttentionDelivery(rt);
      await persistJob(rt);
    }
  }
  await settleIfNeeded(rt);
  return { ok: true };
}

function takePendingPayload(rt) {
  const pending = rt?._payloadPromise ?? null;
  if (rt) rt._payloadPromise = null;
  return pending;
}

/**
 * A requires_action result carries typed approval metadata from the content
 * driver. Map it onto the reducer's own approval events so the job is parked
 * correctly (never silently left to expire as a timeout).
 */
async function applyRequiresAction(rt, result) {
  const approval = isObject(result.approval) ? result.approval : {};
  const kind = typeof approval.kind === "string" ? approval.kind : "generic";
  // Typed, page-text-free metadata attached to the bridge result. The plan is
  // bounded metadata, never instructions.
  rt.contentApproval = {
    kind,
    action: typeof approval.action === "string" ? approval.action.slice(0, 64) : "review",
    start_enabled: approval.start_enabled === true,
    auto_start: approval.auto_start === true,
  };
  if (typeof approval.plan === "string" && approval.plan.length > 0) {
    rt.contentApproval.plan = previewText(approval.plan, 200);
  }

  if (kind === "task_approval" || kind === "task_parked") {
    if (!rt.machine.task.active) {
      await runJobEvent(rt, {
        type: "task_started",
        taskId: rt.machine.conversationId ?? `task_${rt.id}`,
      });
    }
    if (kind === "task_approval") {
      await runJobEvent(rt, {
        type: "task_needs_approval",
        plan: typeof approval.plan === "string" ? approval.plan : null,
      });
    } else {
      await runJobEvent(rt, { type: "needs_user", reason: "task_parked" });
    }
    if (!isTerminal(rt.machine.state) && rt.machine.state !== "needs_user" && rt.machine.state !== "parked") {
      await runJobEvent(rt, { type: "needs_user", reason: "approval_required" });
    }
    return;
  }

  if (kind === "deep_research_plan") {
    await runJobEvent(rt, {
      type: "deep_research_plan",
      autoStart: approval.auto_start === true,
      plan: typeof approval.plan === "string" ? approval.plan : null,
      conversationUrl: rt.machine.conversationUrl ?? undefined,
    });
    if (!isTerminal(rt.machine.state) && rt.machine.state !== "needs_user" && rt.machine.state !== "parked") {
      await runJobEvent(rt, { type: "needs_user", reason: "approval_required" });
    }
    return;
  }

  await runJobEvent(rt, {
    type: "needs_user",
    reason: typeof approval.action === "string" ? `approval_required:${approval.action}` : "approval_required",
  });
}

function partialReason(result) {
  const flags = Array.isArray(result.flags) ? result.flags : [];
  for (const name of ["stopped", "timed_out", "empty_answer", "truncated", "partial"]) {
    if (flags.includes(name)) return name;
  }
  return result.partial === true ? "partial" : "content_partial";
}

async function processContentError(rt, event) {
  const rawCode = typeof event.code === "string" && event.code ? event.code : "internal_error";
  const code = mapErrorCode(rawCode);
  const message = previewText(typeof event.message === "string" ? event.message : "", 300);
  rt.contentError = {
    code,
    message: message || code,
    retryable: event.retryable === true,
    detail: isObject(event.detail) ? event.detail : undefined,
  };
  if (rt.machine.cancelRequested || rt.machine.state === "cancelled" || isTerminal(rt.machine.state)) {
    // Late error after our cancel: acknowledge, never emit a second result.
    broadcast();
    return { ok: true, ignored: "cancelled" };
  }
  if (rawCode === "cancelled" || code === "cancelled") {
    await runJobEvent(rt, { type: "cancel", reason: "content_cancelled" });
  } else if (rawCode === "ambiguous_submit") {
    // The page clicked once but could not prove acceptance: this is the
    // reducer's ambiguous state (bounded reconciliation), not a definitive
    // failure.
    await runJobEvent(rt, { type: "ambiguous", reason: "content_ambiguous_submit" });
  } else {
    await runJobEvent(rt, {
      type: "fail",
      code,
      definitive: true,
      reason: message || code,
    });
  }
  await settleIfNeeded(rt);
  return { ok: true };
}

function noteConversationFromResult(rt, result) {
  const conversationId =
    typeof result.conversation_id === "string" && result.conversation_id.length > 0
      ? result.conversation_id
      : rt.machine.conversationId;
  const conversationUrl =
    typeof result.conversation_url === "string" && result.conversation_url.length > 0
      ? result.conversation_url
      : conversationId
        ? `https://gemini.google.com/app/${conversationId}`
        : null;
  if (conversationId && conversationUrl) {
    rt.machine.conversationId = rt.machine.conversationId ?? conversationId;
    rt.machine.conversationUrl = rt.machine.conversationUrl ?? conversationUrl;
    rememberConversation(conversationId, conversationUrl);
    if (Number.isInteger(rt.tabId)) {
      const entry = tabPool.get(rt.tabId);
      if (entry) {
        entry.conversationId = conversationId;
        if (isGeminiUrl(conversationUrl) && entry.url !== conversationUrl) {
          entry.url = conversationUrl;
          if (rt.tabId === uiState.tabId) uiState.url = conversationUrl;
        }
        void persistPoolSession();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Settling, results, and outbox delivery
// ---------------------------------------------------------------------------

async function settleIfNeeded(rt) {
  if (isTerminal(rt.machine.state)) {
    await finalizeTerminal(rt);
    return;
  }
  if (ATTENTION_STATES.has(rt.machine.state)) {
    await deliverAttention(rt);
  }
}

/**
 * Commit the job snapshot and (optionally) its outbox entry in one storage
 * write, overlapping the pending full-answer IndexedDB put. Returns the
 * committed outbox record for immediate local delivery.
 */
async function commitTerminalState(rt, outboxEntry) {
  const payloadPromise = takePendingPayload(rt);
  let result = null;
  let commitError = null;
  const tasks = [];
  if (store !== null) {
    try {
      const commit = store.commitTerminal({ job: jobRecord(rt), outboxEntry: outboxEntry ?? null });
      tasks.push(
        commit.then(
          (value) => {
            result = value;
          },
          (error) => {
            commitError = error;
          },
        ),
      );
    } catch (error) {
      commitError = error;
    }
  }
  if (payloadPromise !== null) {
    tasks.push(Promise.resolve(payloadPromise).catch(() => null));
  }
  if (tasks.length > 0) await Promise.all(tasks);
  if (commitError !== null) {
    recordError(commitError);
    // Preserve durability if the batched write failed: fall back to the
    // separate job and outbox writes.
    await persistJob(rt);
    if (outboxEntry) await enqueueOutboxEntry(outboxEntry);
  }
  return { result, error: commitError };
}

async function deliverAttention(rt) {
  clearPromptSoftRelease(rt);
  // A parked job is detached from the page: stop any lingering observation
  // without touching Gemini (no stop click, no terminal event) before the
  // slot is released for the next job.
  if (rt.machine.state === "parked" && Number.isInteger(rt.tabId)) {
    await tabSend(
      rt.tabId,
      { type: "GA_DETACH", jobId: rt.id },
      { name: `detach:${rt.id}`, timeoutMs: 5000 },
    );
  }
  let committedOutbox = null;
  let outboxId = null;
  if (!rt.requestClosed) {
    const entry = buildOutboxEntry(rt);
    if (entry !== null) {
      rt.requestClosed = true;
      rt.deliverToBridge = false;
      // Durable before delivery: a restart must not build a second terminal
      // frame for a request the bridge already closed.
      const { result } = await commitTerminalState(rt, entry);
      outboxId = entry.id;
      committedOutbox = result?.outbox ?? null;
    } else {
      const pending = takePendingPayload(rt);
      if (pending !== null) await pending;
    }
  } else {
    rt.deliverToBridge = false;
  }
  resolveResultWaiters(rt);

  if (rt.machine.state !== "ambiguous") {
    const index = queue.indexOf(rt.id);
    if (index >= 0) queue.splice(index, 1);
    releaseJobSlot(rt);
    broadcast();
  } else {
    releaseJobSlot(rt, { quarantine: true });
    broadcast();
  }
  // The bridge send is synchronous when the committed entry is supplied;
  // markDelivered runs in the background so the slot is already free.
  if (outboxId !== null) {
    void deliverOutboxEntry(outboxId, { entry: committedOutbox, deferMarkDelivered: true }).catch(
      recordError,
    );
  }
}

async function finalizeTerminal(rt) {
  if (rt.finalized) return;
  rt.finalized = true;
  clearPromptSoftRelease(rt);
  cancelJobDeadlines(rt);

  let outboxId = null;
  let committedOutbox = null;
  try {
    if (!rt.requestClosed) {
      const entry = buildOutboxEntry(rt);
      rt.requestClosed = true;
      rt.deliverToBridge = false;
      if (entry !== null) {
        rt.outboxId = entry.id;
        outboxId = entry.id;
        const { result } = await commitTerminalState(rt, entry);
        committedOutbox = result?.outbox ?? null;
      } else {
        await commitTerminalState(rt, null);
      }
    } else {
      rt.deliverToBridge = false;
      const late = buildOutboxEntry(rt);
      if (late !== null) {
        late.deliver = false;
        await commitTerminalState(rt, late);
      } else {
        await commitTerminalState(rt, null);
      }
    }
  } catch (error) {
    recordError(error);
  }

  updateLastResult(rt);
  counts.done += 1;
  void persistCounts();
  const index = queue.indexOf(rt.id);
  if (index >= 0) queue.splice(index, 1);
  resolveResultWaiters(rt);
  // The terminal state (and outbox entry) is durable now: release the slot
  // and let the scheduler launch waiting work immediately, without waiting on
  // delivery bookkeeping.
  releaseJobSlot(rt);
  broadcast();
  if (outboxId !== null) {
    void deliverOutboxEntry(outboxId, { entry: committedOutbox, deferMarkDelivered: true }).catch(
      recordError,
    );
  }
  pruneTerminalJobs();
}

/**
 * Evict the oldest finalized terminal runtimes once the recent window is
 * full. Durable job records and outbox entries are untouched: gemini.result
 * and bridge redelivery rehydrate them by id.
 */
function pruneTerminalJobs({ keepId = null } = {}) {
  const terminal = [];
  for (const rt of jobs.values()) {
    if (rt.id === keepId) continue;
    if (activeSlots.has(rt.id)) continue;
    if (resultWaiters.has(rt.id)) continue;
    if (!rt.finalized || !isTerminal(rt.machine.state)) continue;
    terminal.push(rt);
  }
  if (terminal.length <= MAX_TERMINAL_JOBS) return;
  terminal.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  let excess = terminal.length - MAX_TERMINAL_JOBS;
  for (const rt of terminal) {
    if (excess <= 0) break;
    evictJob(rt);
    excess -= 1;
  }
}

function evictJob(rt) {
  if (!rt || !jobs.has(rt.id)) return;
  jobs.delete(rt.id);
  const key = rt.requestKey ?? rt.requestId;
  if (typeof key !== "string" || key.length === 0) return;
  evictedJobRefs.delete(key);
  evictedJobRefs.set(key, { id: rt.id, at: now() });
  while (evictedJobRefs.size > MAX_EVICTED_JOB_REFS) {
    const oldest = evictedJobRefs.keys().next().value;
    evictedJobRefs.delete(oldest);
  }
}

/** Reload an evicted terminal runtime from the durable store on demand. */
async function rehydrateJobById(jobId) {
  if (typeof jobId !== "string" || jobId.length === 0) return null;
  const live = jobs.get(jobId);
  if (live !== undefined) return live;
  if (store === null) return null;
  let record = null;
  try {
    record = await store.getJob(jobId);
  } catch (error) {
    recordError(error);
    return null;
  }
  if (!isObject(record)) return null;
  const rt = hydrateJob(record);
  if (rt === null) return null;
  if (!jobs.has(rt.id)) jobs.set(rt.id, rt);
  if (rt._budgetsMigrated === true) {
    delete rt._budgetsMigrated;
    await persistJob(rt);
  }
  pruneTerminalJobs({ keepId: rt.id });
  return rt;
}

function hasAnswer(rt) {
  const answer = rt.machine.result?.answer ?? rt.machine.extraction?.answer ?? "";
  return typeof answer === "string" && answer.length > 0;
}

function buildOutboxEntry(rt) {
  const state = rt.machine.state;
  const suffix = rt.requestClosed ? `:late:${state}` : "";
  const base = {
    jobId: rt.id,
    requestId: rt.requestId,
    bridgeScope: rt.bridgeScope ?? bridgeScope() ?? undefined,
    seq: rt.lastSeq,
    state,
    createdAt: now(),
  };

  let kind = "error";
  if (state === "completed" || state === "partial" || state === "parked") {
    kind = "result";
  } else if (state === "needs_user") {
    const reason = rt.machine.attentionReason;
    kind =
      reason === "approval_required" ||
      reason === "task_approval" ||
      reason === "task_parked" ||
      rt.contentApproval !== null ||
      rt.machine.task?.needsApproval === true ||
      rt.machine.deepResearch?.needsApproval === true ||
      rt.machine.parkedReason !== null
        ? "result"
        : "error";
  } else if (state === "timed_out" && hasAnswer(rt)) {
    kind = "result";
  } else if (state === "ambiguous") {
    kind = "error";
  }

  const entry = { ...base, id: `result:${rt.requestId}${suffix}`, kind };
  if (kind === "result") {
    entry.result = buildResultEnvelope(rt);
  } else {
    entry.error = buildJobError(rt);
  }
  return entry;
}

function buildResultEnvelope(rt, overrides = {}) {
  const machine = rt.machine;
  const over = isObject(overrides) ? overrides : {};
  // The bridge validates result.state against protocol STATES. Canonicalize
  // here so a jobs.js/protocol.js vocabulary drift can never produce an
  // invalid frame.
  const state = canonicalProtocolState(machine.state, "partial");
  const result = isObject(machine.result) ? machine.result : {};
  const extraction = isObject(machine.extraction) ? machine.extraction : {};
  // Content flags and machine flags both matter: the machine may carry
  // ambiguous_submit / full_answer_unavailable while the content supplies its
  // own list.
  const flags = [
    ...new Set([
      ...(machine.flags ?? []),
      ...(Array.isArray(result.flags) ? result.flags : []),
    ]),
  ];
  if (machine.attentionReason) flags.push(String(machine.attentionReason));
  if (machine.parkedReason) flags.push(String(machine.parkedReason));

  const timing =
    isObject(rt.contentTiming) && Number.isFinite(rt.contentTiming.elapsed_ms)
      ? { elapsed_ms: Math.max(0, Math.trunc(rt.contentTiming.elapsed_ms)) }
      : { elapsed_ms: Math.max(0, now() - rt.createdAt) };

  const contentMedia = Array.isArray(result.media) ? result.media : extraction.media ?? [];
  const media = protocolMedia(contentMedia);
  if (contentMedia.length > media.length) {
    // Media are URLs in the page; no local file exists yet. Never pretend a
    // remote URL is a materialized path.
    flags.push("media_unavailable");
    flags.push("media_not_materialized");
  }

  const answer =
    typeof over.answer === "string"
      ? over.answer
      : typeof result.answer === "string"
        ? result.answer
        : extraction.answer ?? "";

  // The approval metadata is attached after createResultEnvelope, so reserve
  // its bytes first: an oversized result frame is rejected by the bridge.
  const approval = isObject(rt.contentApproval) ? { ...rt.contentApproval } : null;
  const approvalBytes = approval === null ? 0 : byteLengthUtf8(JSON.stringify(approval));
  const requestedMax = Number.isInteger(over.maxBytes)
    ? over.maxBytes
    : Number.isInteger(rt.params.max_chars)
      ? rt.params.max_chars
      : DEFAULT_PREVIEW_BYTES;

  const options = {
    job_id: rt.id,
    conversation_id: machine.conversationId ?? undefined,
    conversation_url: machine.conversationUrl ?? undefined,
    state,
    surface: rt.surface,
    answer,
    citations: Array.isArray(result.citations) ? result.citations : extraction.citations ?? [],
    media,
    flags,
    max_bytes: Math.max(256, requestedMax - approvalBytes - 64),
    timing,
  };
  if (rt.surface === "task" && machine.task?.active) {
    options.task = {
      id: machine.task.id ?? null,
      phase: machine.task.phase ?? null,
      detached: machine.task.detached === true,
    };
  }
  try {
    const envelope = createResultEnvelope(options);
    // The content driver reports the true answer length; a paged slice must
    // still describe the whole answer.
    if (!over.paged && Number.isInteger(extraction.answerChars) && extraction.answerChars > envelope.answer_chars) {
      envelope.answer_chars = extraction.answerChars;
    }
    if (over.paged) {
      envelope.flags = [...new Set([...envelope.flags, "paged"])];
    }
    if (approval !== null) envelope.approval = approval;
    return envelope;
  } catch (error) {
    // Defensive: never let envelope construction swallow a terminal answer.
    recordError(error);
    return createResultEnvelope({
      job_id: rt.id,
      state: "partial",
      surface: rt.surface,
      answer: "",
      flags: ["envelope_failed"],
      timing,
    });
  }
}

/**
 * The protocol media shape carries a materialized local `path` only. Content
 * media entries are page URLs (blob:/https:), which are not files: they are
 * dropped here and reported through the `media_unavailable` flag instead of
 * being mislabelled as paths.
 */
function protocolMedia(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!isObject(item)) continue;
    if (typeof item.path !== "string" || item.path.length === 0) continue;
    out.push({ ...item });
  }
  return out;
}

function buildJobError(rt) {
  const machine = rt.machine;
  const contentError = isObject(rt.contentError) ? rt.contentError : null;
  const code = mapErrorCode(
    contentError?.code ?? machine.errorCode ?? machine.attentionReason ?? reasonCodeFor(machine.state),
  );
  const reason =
    contentError?.message ??
    machine.result?.reason ??
    machine.ambiguousReason ??
    machine.parkedReason ??
    machine.attentionReason ??
    machine.state;
  const detail = {
    job_id: rt.id,
    state: canonicalProtocolState(machine.state, "failed"),
    surface: rt.surface,
  };
  if (contentError?.retryable === true) detail.retryable = true;
  if (isObject(contentError?.detail)) detail.content = contentError.detail;
  return makeErrorEnvelope(code, `job ${rt.id}: ${String(reason)}`, detail);
}

function reasonCodeFor(state) {
  switch (state) {
    case "cancelled":
      return "cancelled";
    case "timed_out":
      return "timeout";
    case "ambiguous":
      return "ambiguous_submit";
    case "failed":
      return "gemini_error";
    default:
      return "gemini_error";
  }
}

async function enqueueOutboxEntry(entry) {
  if (store === null) return;
  try {
    await store.enqueueOutbox(entry);
  } catch (error) {
    recordError(error);
  }
}

async function deliverOutboxEntry(id, { entry = null, deferMarkDelivered = false } = {}) {
  if (store === null) return false;
  let record = entry;
  if (!record) {
    try {
      record = await store.getOutbox(id);
    } catch (error) {
      recordError(error);
      return false;
    }
  }
  if (!record || record.deliveredAt) return false;
  if (record.deliver === false) return false;
  // An entry from a previous native-host process must never answer a reused
  // wire id in the current one.
  if (!entryMatchesScope(record)) return false;
  if (bridge === null || !bridge.connected || !bridge.welcomed) return false;
  try {
    if (record.kind === "error") {
      bridge.sendError({
        id: record.requestId,
        code: mapErrorCode(record.error?.code),
        message: typeof record.error?.message === "string" ? record.error.message : "request failed",
        detail: isObject(record.error?.detail) ? record.error.detail : undefined,
      });
    } else {
      bridge.sendResult({ id: record.requestId, result: record.result });
    }
    const marking = store.markDelivered(id, {
      deliveredAt: now(),
      entry: record,
    });
    if (deferMarkDelivered) {
      marking.catch(recordError);
      return true;
    }
    await marking;
    return true;
  } catch (error) {
    recordError(error);
    return false;
  }
}

/** One delivery attempt per pending outbox entry after a reconnect. */
async function flushOutboxOnce() {
  if (store === null || bridge === null || !bridge.welcomed) return;
  let entries = [];
  try {
    entries = await store.listOutbox({ limit: 50 });
  } catch (error) {
    recordError(error);
    return;
  }
  for (const entry of entries) {
    if (entry.deliver === false || entry.deliveredAt) continue;
    if (!entryMatchesScope(entry)) continue;
    const delivered = await deliverOutboxEntry(entry.id);
    if (!delivered) break;
  }
}

function resolveResultWaiters(rt) {
  const waiters = resultWaiters.get(rt.id);
  if (!waiters) return;
  resultWaiters.delete(rt.id);
  const envelope = buildResultEnvelope(rt);
  for (const waiter of waiters) {
    waiter.cancel?.();
    waiter.respond(envelope);
  }
}

function addResultWaiter(jobId, waiter) {
  let set = resultWaiters.get(jobId);
  if (!set) {
    set = new Set();
    resultWaiters.set(jobId, set);
  }
  set.add(waiter);
}

function removeResultWaiter(jobId, waiter) {
  const set = resultWaiters.get(jobId);
  if (!set) return false;
  const removed = set.delete(waiter);
  if (set.size === 0) resultWaiters.delete(jobId);
  return removed;
}

/**
 * Close the bridge call that owns `requestId`, if any, without touching the
 * underlying job. Approvals withdraw an unsent click; result waits just stop.
 */
async function closeWaiterForRequest(requestId) {
  for (const [jobId, set] of [...resultWaiters.entries()]) {
    for (const waiter of [...set]) {
      if (waiter.requestId !== requestId) continue;
      set.delete(waiter);
      if (set.size === 0) resultWaiters.delete(jobId);
      waiter.cancel?.();
      waiter.settled = true;
      const rt = jobs.get(jobId) ?? null;
      if (rt !== null && waiter.source === "approve" && rt.approvalRequest?.waiter === waiter) {
        const ar = rt.approvalRequest;
        ar.cancelled = true;
        ar.responded = true;
        clearApprovalTimers(ar);
        if (ar.approvalSent !== true) withdrawApproval(rt);
        rt.approvalRequest = null;
        if (rt.approval !== null) rt.approval.state = "cancelled";
        pushApprovalHistory(rt, {
          kind: rt.approval?.kind ?? "unknown",
          action: ar.action,
          outcome: "cancelled",
        });
        await persistJob(rt);
        broadcast();
        releaseApprovalSlot(rt);
      }
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Native bridge handlers
// ---------------------------------------------------------------------------

// Wire request ids are per native-host process (r1, r2, ...). A new host
// process starts at r1 again, so every job and outbox entry records the bridge
// instance id it belongs to: a reused id can never match an old terminal job
// and return the wrong answer.
function bridgeScope() {
  const value = bridge && typeof bridge.bridgeId === "string" ? bridge.bridgeId : null;
  return value && value.length > 0 ? value : null;
}

function requestKeyFor(requestId) {
  if (typeof requestId !== "string" || requestId.length === 0) return null;
  const scope = bridgeScope();
  return scope === null ? requestId : `${scope}\u0000${requestId}`;
}

function entryMatchesScope(entry) {
  if (!isObject(entry)) return false;
  if (entry.bridgeScope === undefined) return true;
  const scope = bridgeScope();
  return scope !== null && entry.bridgeScope === scope;
}

function findJobByRequestId(requestId) {
  if (typeof requestId !== "string" || requestId.length === 0) return null;
  const scope = bridgeScope();
  if (scope === null) {
    // No bridge instance known (pre-welcome or tests): ids cannot be scoped.
    for (const rt of jobs.values()) {
      if (rt.requestId === requestId) return rt;
    }
    return null;
  }
  const key = `${scope}\u0000${requestId}`;
  for (const rt of jobs.values()) {
    if (rt.requestKey === key) return rt;
  }
  return null;
}

/**
 * Request-id lookup that also consults the durable store for a terminal
 * runtime evicted from memory (reconnect redelivery, gemini.result).
 */
async function findJobByRequestIdAsync(requestId) {
  const live = findJobByRequestId(requestId);
  if (live !== null) return live;
  const key = requestKeyFor(requestId);
  if (key === null) return null;
  const ref = evictedJobRefs.get(key);
  if (!ref) return null;
  const rt = await rehydrateJobById(ref.id);
  return rt !== null && rt.requestKey === key ? rt : null;
}

async function findJobByAnyId(id) {
  if (typeof id !== "string" || id.length === 0) return null;
  const inMemory = jobs.get(id);
  if (inMemory !== undefined) return inMemory;
  const byRequest = await findJobByRequestIdAsync(id);
  if (byRequest !== null) return byRequest;
  return rehydrateJobById(id);
}

async function handleBridgeRequest(frame) {
  try {
    await handleBridgeRequestInner(frame);
  } catch (error) {
    // Every bridge request gets a bounded typed answer, even when a helper
    // throws: otherwise the host waits for its whole deadline.
    recordError(error);
    const id = isObject(frame) && typeof frame.id === "string" ? frame.id : undefined;
    safeBridgeSend(() =>
      bridge.sendError({
        id,
        code: mapErrorCode(error instanceof BackgroundError ? error.code : "internal_error"),
        message: previewText(errorText(error), 300) || "request failed",
      }),
    );
  }
}

async function handleBridgeRequestInner(frame) {
  await ensureReady();
  const method = frame?.method;
  if (method === METHODS.STATUS) {
    await handleStatusRequest(frame);
    return;
  }
  if (method === METHODS.RESULT) {
    await handleResultRequest(frame);
    return;
  }
  if (method === APPROVAL_METHOD || method === METHODS.APPROVE) {
    await handleApproveRequest(frame);
    return;
  }
  if (method !== METHODS.ASK && method !== METHODS.REPLY && method !== METHODS.TASK) {
    safeBridgeSend(() =>
      bridge.sendError({ id: frame.id, code: "bad_request", message: "unsupported method" }),
    );
    return;
  }

  const validation = validateRequestParams(method, isObject(frame.params) ? frame.params : {});
  if (!validation.ok) {
    safeBridgeSend(() =>
      bridge.sendError({ id: frame.id, code: validation.error, message: validation.message }),
    );
    return;
  }

  const existing = await findJobByRequestIdAsync(frame.id);
  if (existing !== null) {
    if (isTerminal(existing.machine.state) || ATTENTION_STATES.has(existing.machine.state)) {
      await redeliverExisting(existing);
    } else if (existing.requestClosed) {
      // Detached or soft-released: progress is suppressed for this request,
      // so answer the replay with the handle again instead of leaving the
      // host waiting until its deadline.
      await resendRequestHandle(existing, frame.id);
    } else {
      // A re-sent request after reconnect: force the current progress out even
      // if it was already sent once.
      existing.lastProgressState = null;
      await sendProgressFor(existing);
    }
    return;
  }
  if (evictedJobRefs.has(requestKeyFor(frame.id) ?? frame.id)) {
    // This id was used before but its record is gone (retention). Never
    // resubmit a prompt that may already have been clicked.
    safeBridgeSend(() =>
      bridge.sendError({
        id: frame.id,
        code: "internal_error",
        message: "the request record for this id is no longer available",
      }),
    );
    return;
  }

  const params = frame.params;
  let normalized;
  let surface;
  let mode = "Auto";
  let prompt;
  let conversationId = null;

  if (method === METHODS.ASK) {
    normalized = normalizeAskParams(params);
    surface = resolveSurface(normalized.surface);
    mode = normalized.mode;
    prompt = normalized.prompt;
  } else if (method === METHODS.TASK) {
    normalized = normalizeTaskParams(params);
    surface = "task";
    prompt = normalized.prompt;
  } else {
    normalized = normalizeReplyParams(params);
    surface = resolveSurface(settings.surface);
    prompt = normalized.message;
    conversationId = normalized.conversation_id;
    const conversation = lookupConversation(conversationId);
    if (conversation === null) {
      safeBridgeSend(() =>
        bridge.sendError({
          id: frame.id,
          code: "conversation_not_found",
          message: `conversation ${conversationId} is not tracked by this extension`,
        }),
      );
      return;
    }
  }

  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    safeBridgeSend(() =>
      bridge.sendError({ id: frame.id, code: "bad_request", message: "empty prompt" }),
    );
    return;
  }

  const promptHash = await hashPrompt({ method, conversationId, prompt });
  const duplicate = [...jobs.values()].find(
    (rt) => !isTerminal(rt.machine.state) && rt.promptHash === promptHash,
  );
  if (duplicate) {
    safeBridgeSend(() =>
      bridge.sendError({
        id: frame.id,
        code: "busy",
        message: "the same prompt is already in flight",
        detail: { job_id: duplicate.id, deduped: true },
      }),
    );
    return;
  }

  const id = `gj_${randomId(10)}`;
  const createdAt = now();
  const budgets = budgetsFor(frame, surface, normalized);
  const machine = createInitialJob({
    id,
    promptHash,
    prompt,
    conversationId,
    method: method === METHODS.REPLY ? "reply" : method === METHODS.TASK ? "task" : "ask",
    mode,
    createdAt,
    surface,
    budgets,
  });
  if (method === METHODS.REPLY) {
    machine.conversationUrl = lookupConversation(conversationId)?.url ?? null;
  }

  const bridgeScopeValue = bridgeScope();
  const requestKey = requestKeyFor(frame.id);
  // inlineText and captureMedia are caller/option values the protocol
  // normalizer does not carry; they are merged here so the content driver can
  // inline text attachments and capture media. captureMedia is snapshotted per
  // request: changing the setting applies to new requests only.
  const normalizedParams = {
    ...normalized,
    inlineText: params.inlineText === true,
    captureMedia: settings.captureMedia === true,
  };

  const rt = {
    id,
    requestId: frame.id,
    requestKey,
    bridgeScope: bridgeScopeValue,
    method: canonicalJobMethod(method),
    surface,
    mode,
    params: normalizedParams,
    // normalizeXParams already validated and copied files; reuse that array
    // instead of scanning every base64 payload a second time.
    rawFiles: Array.isArray(normalized.files) ? normalized.files : [],
    promptHash,
    promptPreview: previewText(prompt, 160),
    machine,
    createdAt,
    startedAt: null,
    tabId: null,
    deadlineAt: createdAt + jobCeilingFor(surface, normalized.tools, budgets),
    lastSeq: 0,
    lastProgressState: null,
    lastContentState: null,
    requestClosed: false,
    deliverToBridge: params.detach !== true,
    finalized: false,
    contentAccepted: false,
    runState: null,
    runSentAt: null,
    contentError: null,
    contentApproval: null,
    contentTiming: null,
    approval: null,
    approvalHistory: [],
    approvalRequest: null,
    approvalControlInFlight: false,
    promptSoftCancel: null,
    cancelledSent: false,
    eventCounter: 0,
    journalSeq: 0,
    opChain: Promise.resolve(),
    outboxId: null,
    armedKinds: new Set(),
    armedTimers: new Map(),
  };

  jobs.set(id, rt);
  queue.push(id);
  await persistJob(rt);
  broadcast();
  await sendProgressFor(rt);

  if (params.detach === true) {
    // Detached callers get a handle immediately; the terminal result is kept
    // in the outbox for gemini.result and is never pushed to the bridge.
    rt.requestClosed = true;
    rt.deliverToBridge = false;
    await persistJob(rt);
    safeBridgeSend(() =>
      bridge.sendResult({
        id: rt.requestId,
        result: createResultEnvelope({
          job_id: rt.id,
          conversation_id: rt.machine.conversationId ?? undefined,
          state: "queued",
          surface: rt.surface,
          answer: "",
          flags: ["detached"],
        }),
      }),
    );
  } else {
    // Honor an explicit wait_s at the extension as well: direct native-host
    // clients (not only the MCP proxy) get a generating/soft_wait handle when
    // the soft wait expires, while the job keeps running under its budgets.
    armPromptSoftRelease(rt);
  }

  dispatchNext();
}

function resolveSurface(requested) {
  if (requested === "task") return "task";
  if (requested === "auto") return settings.surface === "task" ? "task" : "chat";
  if (requested === "chat") return "chat";
  return settings.surface === "task" ? "task" : "chat";
}

/** Normalize a Gemini tool label for alias matching ("Deep-Research" -> "deep research"). */
function normalizeToolLabel(value) {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .replace(/[^a-z0-9 ]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when the requested tool list names Deep Research or one of its aliases. */
function requestsDeepResearch(tools) {
  if (!Array.isArray(tools)) return false;
  return tools.some((label) => {
    const normalized = normalizeToolLabel(label);
    return normalized === "deep research" || normalized.replace(/\s+/g, "") === "deepresearch";
  });
}

/** True for a Task job or a Chat job that asks for Deep Research. */
function isLongRunningSurface(surface, tools) {
  return surface === "task" || requestsDeepResearch(tools);
}

/** The work ceiling for a new or resumed job. */
function jobCeilingFor(surface, tools, budgets) {
  return isLongRunningSurface(surface, tools) ? budgets.taskCeiling : budgets.chatCeiling;
}

// wait_s is a client soft wait, never a job budget: a 5 s detach or a 3 s
// minimum wait must not shrink the chat/task ceiling or the hard ceiling. The
// job's deadline comes from the job machine's budgets only. Deep Research in
// Chat gets the long Task ceiling (up to 30 min) because a report takes
// minutes; ordinary chat keeps the configured chat ceiling (default 180 s).
function budgetsFor(_frame, _surface, params = {}) {
  const configured = clampInteger(
    settings.defaultWaitMs,
    15000,
    DEFAULT_BUDGETS.ceilingHard,
    DEFAULT_BUDGETS.chatCeiling,
  );
  const tools = isObject(params) ? params.tools : [];
  const longSurface = isLongRunningSurface(_surface, tools);
  const chatCeiling = longSurface
    ? Math.min(DEFAULT_BUDGETS.taskCeiling, Math.max(configured, DEFAULT_BUDGETS.taskCeiling))
    : configured;
  return {
    chatCeiling,
    ceilingHard: DEFAULT_BUDGETS.ceilingHard,
    taskCeiling: DEFAULT_BUDGETS.taskCeiling,
    // A long-running research/task job can be quiet for minutes while Gemini
    // works; only the work ceiling bounds it, not a short chat stall window.
    ...(longSurface
      ? {
          thinkingStall: DEFAULT_BUDGETS.taskCeiling,
          streamingStall: DEFAULT_BUDGETS.taskCeiling,
        }
      : {}),
    // SUBMIT_INTENT is persisted before GA_RUN, so the acceptance deadline
    // starts during page preparation. Give preparation the same bounded
    // window as the pre-submit watchdog; the content driver enforces its own
    // 15 s acceptance budget and reports the real outcome.
    sendAcceptance: PRE_SUBMIT_TIMEOUT_MS,
  };
}

/**
 * Answer a replayed request whose bridge request was already closed (detach
 * or soft wait) with the same handle again: progress is suppressed for it, and
 * the host must not wait until its deadline.
 */
async function resendRequestHandle(rt, requestId) {
  const detached = rt.params?.detach === true;
  const result = createResultEnvelope({
    job_id: rt.id,
    conversation_id: rt.machine.conversationId ?? undefined,
    conversation_url: rt.machine.conversationUrl ?? undefined,
    state: detached ? "queued" : "generating",
    surface: rt.surface,
    answer: "",
    flags: detached ? ["detached"] : ["soft_wait"],
    max_bytes: Number.isInteger(rt.params?.max_chars)
      ? rt.params.max_chars
      : DEFAULT_PREVIEW_BYTES,
    timing: { elapsed_ms: Math.max(0, now() - rt.createdAt) },
  });
  safeBridgeSend(() => bridge.sendResult({ id: requestId, result }));
}

async function redeliverExisting(rt) {
  if (store === null) return;
  try {
    const entries = await store.listOutbox({ includeDelivered: true, limit: 50 });
    const matches = entries
      .filter((entry) => entry.requestId === rt.requestId)
      // An entry from another bridge instance can never answer this request.
      .filter((entry) => entry.bridgeScope === undefined || rt.bridgeScope === undefined || entry.bridgeScope === rt.bridgeScope)
      .sort((a, b) => (a.enqueuedAt ?? 0) - (b.enqueuedAt ?? 0));
    for (const entry of matches) {
      if (entry.deliveredAt) continue;
      if (await deliverOutboxEntry(entry.id)) return;
    }
    // Nothing durable was redelivered (for example the worker died before the
    // outbox write): rebuild once from the persisted terminal machine.
    const entry = buildOutboxEntry(rt);
    if (entry !== null) {
      await enqueueOutboxEntry(entry);
      await deliverOutboxEntry(entry.id);
    }
  } catch (error) {
    recordError(error);
  }
}

async function handleStatusRequest(frame) {
  const action = frame?.params?.action;
  if (action === "health") {
    const alias = activeJobAlias();
    const summary = [
      `bridge: ${bridge !== null && bridge.connected ? "connected" : "disconnected"}`,
      `queue: ${queue.length}`,
      `active: ${alias ?? "none"}`,
      `activeJobs: ${activeSlotEntries().length}/${settings.maxConcurrentJobs}`,
      `paused: ${settings.paused}`,
      `tab: ${uiState.tabId ?? "none"}`,
      `poolTabs: ${tabPool.size}`,
    ].join("\n");
    await respondBridgeResult(
      frame.id,
      createResultEnvelope({ state: "complete", answer: summary, flags: ["status"] }),
    );
    return;
  }

  const requestedId = typeof frame?.params?.job_id === "string" && frame.params.job_id.length > 0
    ? frame.params.job_id
    : null;
  const alias = activeJobAlias();
  const target = requestedId !== null
    ? await findJobByAnyId(requestedId)
    : alias
      ? jobs.get(alias) ?? null
      : null;
  if (target === null) {
    safeBridgeSend(() =>
      bridge.sendError({
        id: frame.id,
        code: "bad_request",
        message: requestedId !== null ? "unknown job" : "no job to cancel",
      }),
    );
    return;
  }
  const outcome = await cancelJobInternal(target.id, "bridge_status_cancel", { silentBridge: true });
  await respondBridgeResult(
    frame.id,
    createResultEnvelope({
      job_id: target.id,
      state: "cancelled",
      answer: `cancel requested for ${target.id}`,
      flags: ["status"],
    }),
  );
  void outcome;
}

async function handleResultRequest(frame) {
  const jobId = frame?.params?.job_id;
  const rt = await findJobByAnyId(jobId);
  const maxBytes = Number.isInteger(frame?.params?.max_chars)
    ? frame.params.max_chars
    : DEFAULT_PREVIEW_BYTES;
  const offset = Number.isInteger(frame?.params?.offset) ? Math.max(0, frame.params.offset) : 0;

  if (rt === null) {
    safeBridgeSend(() =>
      bridge.sendError({ id: frame.id, code: "bad_request", message: "unknown job" }),
    );
    return;
  }
  if (ensureLongJobBudgets(rt, { rebaseStale: false })) await persistJob(rt);

  // A needs_user job whose approval observation is still waiting for Gemini
  // to auto-start is not a fresh human decision: let a result wait stay live
  // and return generating/soft_wait (or the eventual terminal) instead of
  // immediately re-surfacing requires_action.
  const ready =
    isTerminal(rt.machine.state) ||
    (ATTENTION_STATES.has(rt.machine.state) && !isObservingApprovalStart(rt));
  if (ready) {
    const result = await pagedResultEnvelope(rt, offset, maxBytes);
    safeBridgeSend(() => bridge.sendResult({ id: frame.id, result }));
    return;
  }

  const deadlineBound = Number.isFinite(frame?.deadlineMs)
    ? Math.max(0, Math.trunc(frame.deadlineMs) - APPROVAL_REQUEST_MARGIN_MS)
    : null;
  let waitMs = clampInteger(
    typeof frame?.params?.wait_s === "number"
      ? frame.params.wait_s * 1000
      : RESULT_WAIT_DEFAULT_MS,
    0,
    Math.min(RESULT_WAIT_MAX_MS, TIMEOUTS.hardCeiling),
    RESULT_WAIT_DEFAULT_MS,
  );
  // The host's request deadline always wins; the extension waiter never
  // outlives it.
  if (deadlineBound !== null) waitMs = Math.min(waitMs, deadlineBound);
  if (waitMs === 0) {
    const result = await pagedResultEnvelope(rt, offset, maxBytes);
    safeBridgeSend(() => bridge.sendResult({ id: frame.id, result }));
    return;
  }

  const waiter = {
    requestId: frame.id,
    source: "result",
    settled: false,
    // The terminal envelope is only a wake-up: paging always reads the full
    // durable answer, never the already-truncated preview.
    respond: () => {
      if (waiter.settled) return;
      waiter.settled = true;
      void pagedResultEnvelope(rt, offset, maxBytes)
        .then((result) => respondBridgeResult(frame.id, result))
        .catch(recordError);
    },
    cancel: null,
  };
  // A result wait is a soft wait, not a job deadline: a plain timer fires on
  // time while the worker lives, and worker death is covered by the MCP soft
  // release and the host transport deadline. An alarms-backed timer would be
  // 30 s-granular and could double-respond.
  waiter.cancel = scheduleSoftTimer(waitMs, () => {
    if (waiter.settled) return;
    waiter.settled = true;
    removeResultWaiter(rt.id, waiter);
    void pagedResultEnvelope(rt, offset, maxBytes)
      .then((envelope) => {
        // A result wait is a soft wait: the job keeps running and the caller
        // gets a live handle with both documented timeout flags. Attention
        // states keep their own state so a human decision is not hidden.
        envelope.flags = [...new Set([...(envelope.flags ?? []), "soft_wait", "wait_timeout"])];
        if (
          !isTerminal(rt.machine.state) &&
          (!ATTENTION_STATES.has(rt.machine.state) || isObservingApprovalStart(rt))
        ) {
          envelope.state = "generating";
        }
        return respondBridgeResult(frame.id, envelope);
      })
      .catch(recordError);
  });
  if (waiter.cancel === null) {
    const result = await pagedResultEnvelope(rt, offset, maxBytes);
    safeBridgeSend(() => bridge.sendResult({ id: frame.id, result }));
    return;
  }
  addResultWaiter(rt.id, waiter);
}

/**
 * Schedule a one-shot bounded deadline. Uses the watchdog (alarm backstop for
 * long waits), then a plain timer. Returns a cancel function, or null when no
 * timer exists at all.
 */
function scheduleBounded(name, ms, callback) {
  const delay = Math.max(1, Number.isFinite(ms) ? ms : 1);
  if (watchdog !== null) {
    try {
      const handle = watchdog.arm(name, delay, callback, { alarm: true });
      return () => {
        try {
          handle.cancel();
        } catch {
          // already fired
        }
      };
    } catch {
      // No alarm backend: fall through to a plain timer.
    }
  }
  if (typeof globalThis.setTimeout === "function") {
    const timer = globalThis.setTimeout(callback, delay);
    return () => {
      try {
        globalThis.clearTimeout(timer);
      } catch {
        // best effort
      }
    };
  }
  return null;
}

/**
 * Schedule a one-shot soft timer on the worker's own event loop. Returns a
 * cancel function, or null when timers are unavailable.
 */
function scheduleSoftTimer(ms, callback) {
  if (typeof globalThis.setTimeout !== "function") return null;
  const delay = Math.max(1, Number.isFinite(ms) ? ms : 1);
  const timer = globalThis.setTimeout(() => {
    try {
      callback();
    } catch (error) {
      recordError(error);
    }
  }, delay);
  return () => {
    try {
      globalThis.clearTimeout(timer);
    } catch {
      // best effort
    }
  };
}

/**
 * Deliver a control-call result now, or durably queue it when the bridge is
 * down so a reconnect still answers the host request.
 */
async function respondBridgeResult(id, result) {
  if (safeBridgeSend(() => bridge.sendResult({ id, result }))) return true;
  await enqueueOutboxEntry({
    id: `result:${id}:wait`,
    requestId: id,
    bridgeScope: bridgeScope() ?? undefined,
    kind: "result",
    state: typeof result?.state === "string" ? result.state : undefined,
    result,
    createdAt: now(),
  });
  return false;
}

/** Same durable delivery for a control-call error frame. */
async function respondBridgeError(id, code, message, detail) {
  const safeCode = mapErrorCode(code);
  const safeMessage = previewText(typeof message === "string" ? message : "request failed", 300) || "request failed";
  if (safeBridgeSend(() => bridge.sendError({ id, code: safeCode, message: safeMessage, detail }))) {
    return true;
  }
  await enqueueOutboxEntry({
    id: `error:${id}:wait`,
    requestId: id,
    bridgeScope: bridgeScope() ?? undefined,
    kind: "error",
    error: { code: safeCode, message: safeMessage, detail },
    createdAt: now(),
  });
  return false;
}

/**
 * Page the FULL answer, not the preview: the payload written when the
 * extraction arrived (or the machine copy when no payload backend exists).
 * `next_offset` indexes the full answer, so it is rebased by `offset`.
 */
async function pagedResultEnvelope(rt, offset, maxBytes) {
  const full = await readFullAnswer(rt);
  if (typeof full !== "string" || full.length === 0) return buildResultEnvelope(rt);
  const slice = offset > 0 ? full.slice(offset) : full;
  const envelope = buildResultEnvelope(rt, { answer: slice, maxBytes, paged: offset > 0 });
  envelope.answer_chars = full.length;
  if (envelope.next_offset !== null) envelope.next_offset = offset + envelope.next_offset;
  else if (offset > 0 && envelope.answer.length === 0) {
    envelope.flags = [...new Set([...envelope.flags, "offset_past_end"])];
  }
  return envelope;
}

async function readFullAnswer(rt) {
  if (store !== null) {
    try {
      const payload = await store.getPayload(rt.id, "answer");
      if (isObject(payload) && typeof payload.text === "string" && payload.text.length > 0) {
        return payload.text;
      }
    } catch (error) {
      recordError(error);
    }
  }
  const extraction = rt.machine.extraction;
  return extraction && typeof extraction.answer === "string" ? extraction.answer : "";
}

/**
 * Cancel a prompt request's extension-side soft-wait timer. Never cancels a
 * job; only stops the one-shot generating/soft_wait reply for its request id.
 */
function clearPromptSoftRelease(rt) {
  if (rt === null || typeof rt !== "object") return;
  if (typeof rt.promptSoftCancel === "function") {
    try {
      rt.promptSoftCancel();
    } catch {
      // already fired
    }
  }
  rt.promptSoftCancel = null;
}

/** Arm the explicit wait_s soft release for a prompt request, if supplied. */
function armPromptSoftRelease(rt) {
  clearPromptSoftRelease(rt);
  if (rt === null || rt.requestClosed || rt.params?.detach === true) return;
  const seconds = rt.params?.wait_s;
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return;
  const waitMs = Math.min(
    TIMEOUTS.hardCeiling,
    Math.max(WAIT_DEFAULTS.minimum, Math.trunc(seconds * 1000)),
  );
  rt.promptSoftCancel = scheduleSoftTimer(waitMs, () => {
    rt.promptSoftCancel = null;
    void enqueueJobOp(rt, () => softReleasePromptRequest(rt)).catch(recordError);
  });
}

/**
 * Respond once with generating + soft_wait and close only this bridge request.
 * The job keeps its queue slot and deadline; the terminal stays in the job
 * store and late outbox entry (deliver:false) for gemini.result.
 */
async function softReleasePromptRequest(rt) {
  if (rt === null || rt.finalized || rt.requestClosed) return;
  if (isTerminal(rt.machine.state) || ATTENTION_STATES.has(rt.machine.state)) return;
  rt.requestClosed = true;
  rt.deliverToBridge = false;
  await persistJob(rt);
  const maxBytes = Number.isInteger(rt.params?.max_chars)
    ? rt.params.max_chars
    : DEFAULT_PREVIEW_BYTES;
  const envelope = await pagedResultEnvelope(rt, 0, maxBytes);
  envelope.state = "generating";
  envelope.flags = [...new Set([...(envelope.flags ?? []), "soft_wait"])];
  await respondBridgeResult(rt.requestId, envelope);
  broadcast();
}

async function handleBridgeCancel(frame) {
  // The host has already settled this request, so free the inbound slot
  // before any async work: an immediate gemini.result must not be rejected as
  // busy while requestClosed is still being persisted.
  try {
    bridge?.releaseInflight?.(frame?.id);
  } catch {
    // bridge not ready or id already released
  }
  await ensureReady();
  const requestId = typeof frame?.id === "string" ? frame.id : undefined;

  // A cancel of an approve/result waiter closes only that call. The job keeps
  // running and remains collectable with gemini_result.
  if (requestId !== undefined && (await closeWaiterForRequest(requestId))) {
    safeBridgeSend(() => bridge.sendAck({ id: requestId, terminal: true }));
    broadcast();
    return;
  }

  const rt = await findJobByRequestIdAsync(requestId);
  if (rt === null) {
    // Unknown request: still close the host's pending id instead of leaving
    // the cancel unanswered.
    safeBridgeSend(() => bridge.sendAck({ id: frame?.id, terminal: true }));
    return;
  }
  clearPromptSoftRelease(rt);
  if (isTerminal(rt.machine.state)) {
    safeBridgeSend(() => bridge.sendAck({ id: frame.id, terminal: true }));
    return;
  }

  if (frame?.reason === SOFT_RELEASE_REASON) {
    // The caller stopped waiting; the job must not stop. Close only the bridge
    // request: progress/terminal delivery for this id ends, the terminal copy
    // stays in the outbox for gemini.result, and the job keeps its queue slot
    // and its own deadline.
    await enqueueJobOp(rt, async () => {
      if (!rt.requestClosed) {
        rt.requestClosed = true;
        rt.deliverToBridge = false;
        await persistJob(rt);
      }
    }).catch(recordError);
    safeBridgeSend(() => bridge.sendAck({ id: frame.id, terminal: true }));
    broadcast();
    return;
  }

  await cancelJobInternal(rt.id, typeof frame.reason === "string" ? frame.reason : "bridge_cancel", {
    silentBridge: true,
  });
  safeBridgeSend(() => bridge.sendAck({ id: frame.id, terminal: true }));
  // We just declared the request terminal ourselves; do not keep a local
  // in-flight slot for an id the host will never answer again.
  bridge?.releaseInflight?.(frame.id);
}

async function handleBridgeAck(frame) {
  await ensureReady();
  if (frame?.terminal === true && store !== null) {
    try {
      const entries = await store.listOutbox({ includeDelivered: true, limit: 100 });
      for (const entry of entries) {
        if (entry.requestId !== frame.id || entry.deliveredAt) continue;
        if (!entryMatchesScope(entry)) continue;
        await store.markDelivered(entry.id, { deliveredAt: now() });
        break;
      }
    } catch (error) {
      recordError(error);
    }
  }
}

async function handleBridgeErrorFrame(frame) {
  await ensureReady();
  const code = mapErrorCode(frame?.code);
  lastErrorText = `${code}: ${typeof frame?.message === "string" ? frame.message : "bridge error"}`;
  uiState.lastError = lastErrorText;
  const requestId = typeof frame?.id === "string" ? frame.id : undefined;
  const rt = requestId !== undefined ? await findJobByRequestIdAsync(requestId) : null;
  if (rt !== null) clearPromptSoftRelease(rt);
  if (rt !== null && !rt.requestClosed && !isTerminal(rt.machine.state)) {
    await queueJobEvent(rt, {
      type: "fail",
      code,
      definitive: false,
      reason: "bridge_error",
    });
  } else if (requestId !== undefined) {
    // A control call (approve/result waiter) may own this id: the host has
    // already failed it, so just release the local waiter.
    await closeWaiterForRequest(requestId);
  }
  broadcast();
}

function handleBridgeWelcome() {
  bridgeReconnectAttempt = 0;
  if (watchdog !== null) {
    try {
      watchdog.cancel("bridge:reconnect");
    } catch {
      // nothing armed
    }
  }
  uiState.bridgeId = bridge?.bridgeId ?? null;
  void flushOutboxOnce().catch(recordError);
  broadcast();
}

function handleBridgeDisconnect(info) {
  uiState.bridgeId = null;
  if (info?.error) {
    lastErrorText = truncateUtf8(sanitizeText(errorText(info.error)), 300).text;
    uiState.lastError = lastErrorText;
  }
  scheduleBridgeReconnect(info?.reason ?? "disconnected");
  broadcast();
}

function scheduleBridgeReconnect(reason) {
  if (watchdog === null) return;
  if (bridge !== null && bridge.connected) return;
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** bridgeReconnectAttempt);
  bridgeReconnectAttempt = Math.min(bridgeReconnectAttempt + 1, 10);
  try {
    watchdog.arm("bridge:reconnect", delay, () => {
      void reconnectBridge().catch(recordError);
    }, { alarm: true });
  } catch (error) {
    recordError(error);
  }
  void reason;
}

async function reconnectBridge() {
  await ensureReady();
  if (bridge === null || bridge.connected) return;
  try {
    bridge.connect();
  } catch (error) {
    recordError(error);
  }
}

// ---------------------------------------------------------------------------
// Media capture (downloads interception + offscreen BLOBS document)
// ---------------------------------------------------------------------------

function offscreenSupported() {
  return Boolean(api?.offscreen && typeof api.offscreen.createDocument === "function");
}

function queueOffscreen(task) {
  const next = offscreenChain.then(task, task);
  offscreenChain = next.then(
    () => {},
    () => {},
  );
  return next;
}

async function offscreenCall(method, ...args) {
  const offscreen = api?.offscreen;
  if (!offscreen || typeof offscreen[method] !== "function") return undefined;
  const returned = offscreen[method](...args);
  return returned && typeof returned.then === "function" ? await returned : returned;
}

/** Open the BLOBS document once; serialized so two blobs cannot race it. */
async function ensureOffscreenDocument() {
  if (!offscreenSupported()) {
    throw new BackgroundError("media_capture_unsupported", "the offscreen API is unavailable");
  }
  return queueOffscreen(async () => {
    let open = offscreenOpen;
    if (!open) {
      try {
        if (typeof api.offscreen.hasDocument === "function") {
          open = await offscreenCall("hasDocument");
        } else if (runtime && typeof runtime.getContexts === "function") {
          const contexts = await runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
          open = Array.isArray(contexts) && contexts.length > 0;
        }
      } catch {
        open = false;
      }
    }
    if (open) {
      offscreenOpen = true;
      return true;
    }
    await offscreenCall("createDocument", {
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Materialize generated media blobs for download",
    });
    offscreenOpen = true;
    return true;
  });
}

async function closeOffscreenDocument() {
  if (!offscreenSupported()) return;
  await queueOffscreen(async () => {
    if (offscreenLeases > 0) return;
    try {
      await offscreenCall("closeDocument");
    } catch (error) {
      if (!/No offscreen document/i.test(errorText(error))) recordError(error);
    }
    offscreenOpen = false;
  });
}

async function sendOffscreenMessage(message, timeoutMs = 10000) {
  const sending = callApi(runtime, "sendMessage", message);
  const outcome = await withWatchdogDeadline(sending, `offscreen:${message.type}`, timeoutMs);
  if (outcome.timedOut) throw new BackgroundError("media_capture_failed", "the offscreen document did not answer");
  if (outcome.error) throw outcome.error;
  return isObject(outcome.value) ? outcome.value : { ok: false, error: "bad_offscreen_reply" };
}

function base64DecodedLength(value) {
  if (typeof value !== "string" || value.length === 0) return -1;
  const text = value.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return -1;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return (text.length / 4) * 3 - padding;
}

/**
 * Media messages come from the extension's own content script in the Gemini
 * tab. A page can never forge sender.id; the tab check keeps it scoped.
 */
function isTrustedContentSender(sender) {
  if (!isObject(sender) || runtime === null || sender.id !== runtime.id) return false;
  const tab = sender.tab;
  if (!isObject(tab) || !Number.isInteger(tab.id)) return false;
  if (typeof tab.url === "string" && tab.url.length > 0) return isGeminiUrl(tab.url);
  // Some engines omit sender.tab.url for content scripts; the owned job tab is
  // the fallback identity.
  return [...jobs.values()].some((rt) => rt.tabId === tab.id);
}

async function handleMediaMessage(message, sender) {
  await ensureReady();
  if (!isTrustedContentSender(sender)) return { ok: false, error: "unauthorized" };
  const senderTabId = sender?.tab?.id;
  if (message.type !== "GA_MEDIA_PREPARE") {
    // Token messages belong to the capture session, which is bound to the
    // tab of its own job; another job's tab can never drive it.
    const snapshot = mediaCapture?.snapshot?.() ?? null;
    if (snapshot !== null && snapshot.tabId !== senderTabId) {
      return { ok: false, error: "unauthorized" };
    }
  }
  switch (message.type) {
    case "GA_MEDIA_PREPARE":
      return prepareMediaCapture(message, sender);
    case "GA_MEDIA_BLOB":
      return addCaptureBlob(message, sender);
    case "GA_MEDIA_WAIT":
      return waitForMediaCapture(message, sender);
    case "GA_MEDIA_RELEASE":
      return releaseMediaCapture(message, sender);
    default:
      return { ok: false, error: "unknown_media_message" };
  }
}

async function prepareMediaCapture(message, sender) {
  const rt = typeof message.jobId === "string" ? jobs.get(message.jobId) ?? null : null;
  if (rt !== null) {
    if (!slotIsActive(rt) || rt.tabId !== sender.tab.id) return { ok: false, error: "unauthorized" };
    if (rt.params?.captureMedia !== true) return { ok: false, error: "capture_unsupported" };
  }
  if (!downloadsApi || !downloadsApi.onDeterminingFilename) {
    return { ok: false, error: "capture_unsupported" };
  }
  // A finished or expired session must not block the next capture.
  if (mediaCapture !== null) {
    const current = mediaCapture.snapshot();
    if (mediaCapture.outcome().pending && current !== null && current.deadlineAt > now()) {
      return { ok: false, error: "capture_busy" };
    }
    const finished = mediaCapture.release();
    mediaCapture = null;
    cancelMediaFallbackTimer();
    mediaFallbackAttempted.clear();
    if (mediaDeadlineCancel) {
      try {
        mediaDeadlineCancel();
      } catch {
        // already fired
      }
      mediaDeadlineCancel = null;
    }
    for (const id of finished.cancelledIds) {
      void cancelDownload(id);
      void revokeBlobLease(id);
    }
  }
  cancelMediaFallbackTimer();
  mediaFallbackAttempted.clear();

  const canOffscreen = offscreenSupported();
  const rawSlots = Array.isArray(message.slots) ? message.slots : [];
  if (rawSlots.length === 0 || rawSlots.length > MEDIA_LIMITS.MAX_ITEMS) {
    return { ok: false, error: "bad_slots" };
  }
  const slots = [];
  let downgradedBlob = false;
  for (const raw of rawSlots) {
    if (!isObject(raw)) continue;
    let mode = raw.mode === "download" || raw.mode === "blob" ? raw.mode : "skip";
    // The background may downgrade a hint it cannot serve.
    if (mode === "blob" && !canOffscreen) {
      mode = "skip";
      downgradedBlob = true;
    }
    slots.push({
      i: Number.isInteger(raw.i) ? raw.i : slots.length,
      url: typeof raw.url === "string" ? raw.url : "",
      kind: raw.kind === "image" || raw.kind === "video" || raw.kind === "audio" ? raw.kind : "file",
      mime: typeof raw.mime === "string" ? raw.mime : "",
      alt: typeof raw.alt === "string" ? raw.alt : "",
      width: Number.isInteger(raw.width) ? raw.width : undefined,
      height: Number.isInteger(raw.height) ? raw.height : undefined,
      mode,
    });
  }
  if (slots.length === 0) return { ok: false, error: "bad_slots" };

  const token = `cap_${randomId(8)}`;
  const deadlineMs = clampInteger(message.deadlineMs, 5000, MEDIA_LIMITS.TIMEOUT_MS.hard, 30000);
  let deadlineAt = now() + deadlineMs;
  if (rt !== null && Number.isFinite(rt.deadlineAt)) {
    deadlineAt = Math.min(deadlineAt, rt.deadlineAt - MEDIA_LIMITS.DEADLINE_MARGIN_MS);
  }
  if (deadlineAt <= now()) return { ok: false, error: "bad_slots" };

  const capture = createMediaCapture({ now });
  const prepared = capture.prepare({
    token,
    jobId: rt?.id ?? (typeof message.jobId === "string" ? message.jobId.slice(0, 128) : "job"),
    tabId: sender.tab.id,
    slots,
    deadlineAt,
    flags: downgradedBlob ? ["media_capture_unsupported"] : [],
  });
  if (prepared.ok !== true) return prepared;
  mediaCapture = capture;
  mediaBlobBytes = 0;
  mediaDeadlineCancel = scheduleBounded(`media:${token}`, Math.max(1, deadlineAt - now()), () => {
    void expireCapture().catch(recordError);
  });
  broadcast();
  return prepared;
}

async function addCaptureBlob(message) {
  const capture = mediaCapture;
  const snapshot = capture?.snapshot();
  if (capture === null || snapshot === null || message.token !== snapshot.token) {
    return { ok: false, error: "unknown_capture" };
  }
  const i = Number.isInteger(message.i) ? message.i : -1;
  const slot = snapshot.slots.find((candidate) => candidate.i === i);
  if (!slot || slot.mode !== "blob" || slot.terminal) return { ok: false, error: "unknown_capture" };

  const mime =
    typeof message.mime === "string" && message.mime.length > 0
      ? message.mime
      : slot.kind === "image"
        ? "image/png"
        : "";
  if (!isAllowedBlobMime(mime)) {
    capture.fail(i, "media_mime_rejected");
    return { ok: false, error: "bad_mime" };
  }
  const dataBase64 = typeof message.dataBase64 === "string" ? message.dataBase64 : "";
  const decoded = base64DecodedLength(dataBase64);
  if (decoded <= 0 || (Number.isInteger(message.bytes) && message.bytes !== decoded)) {
    capture.fail(i, "media_capture_failed");
    return { ok: false, error: "bad_blob" };
  }
  const kind = mimeKind(mime) ?? slot.kind;
  const cap = MEDIA_LIMITS.MAX_BLOB_BYTES[kind] ?? MEDIA_LIMITS.MAX_BLOB_BYTES.image;
  if (decoded > cap || mediaBlobBytes + decoded > MEDIA_LIMITS.MAX_BLOB_BYTES_PER_JOB) {
    capture.fail(i, "media_too_large");
    return { ok: false, error: "too_large" };
  }

  // Reserve the lease before opening: a concurrent revoke of the last blob
  // must not close the document between create and use.
  offscreenLeases += 1;
  try {
    await ensureOffscreenDocument();
  } catch (error) {
    offscreenLeases = Math.max(0, offscreenLeases - 1);
    recordError(error);
    capture.fail(i, "media_capture_unsupported");
    return { ok: false, error: "capture_unsupported" };
  }
  const offscreenId = `b_${randomId(8)}`;
  let reply;
  try {
    reply = await sendOffscreenMessage(
      { target: "offscreen", type: "GA_BLOB_CREATE", id: offscreenId, mime, dataBase64 },
      15000,
    );
  } catch (error) {
    recordError(error);
    await dropOffscreenLease();
    capture.fail(i, "media_capture_failed");
    return { ok: false, error: "offscreen_failed" };
  }
  if (reply?.ok !== true || typeof reply.url !== "string") {
    await dropOffscreenLease();
    capture.fail(
      i,
      reply?.error === "bad_mime"
        ? "media_mime_rejected"
        : reply?.error === "too_large"
          ? "media_too_large"
          : "media_capture_failed",
    );
    return { ok: false, error: typeof reply?.error === "string" ? reply.error : "offscreen_failed" };
  }

  const filename = mediaRelativePath({
    jobId: snapshot.jobId,
    index: i,
    kind: slot.kind,
    mime: reply.mime ?? mime,
  });
  let downloadId;
  try {
    downloadId = await callApi(downloadsApi, "download", {
      url: reply.url,
      filename,
      conflictAction: "uniquify",
      saveAs: false,
    });
  } catch (error) {
    recordError(error);
    await sendOffscreenMessage({ target: "offscreen", type: "GA_BLOB_REVOKE", id: offscreenId }, 5000).catch(
      recordError,
    );
    await dropOffscreenLease();
    capture.fail(i, "media_download_failed");
    return { ok: false, error: "download_failed" };
  }
  if (!Number.isInteger(downloadId)) {
    await sendOffscreenMessage({ target: "offscreen", type: "GA_BLOB_REVOKE", id: offscreenId }, 5000).catch(
      recordError,
    );
    await dropOffscreenLease();
    capture.fail(i, "media_download_failed");
    return { ok: false, error: "download_failed" };
  }
  blobLeases.set(downloadId, { offscreenId, url: reply.url, slotIndex: i });
  blobMeta.set(downloadId, {
    sha256: typeof reply.sha256 === "string" ? reply.sha256 : undefined,
    width: Number.isInteger(reply.width) ? reply.width : undefined,
    height: Number.isInteger(reply.height) ? reply.height : undefined,
    mime: typeof reply.mime === "string" ? reply.mime : mime,
    bytes: Number.isFinite(reply.bytes) ? reply.bytes : decoded,
  });
  mediaBlobBytes += decoded;
  capture.trackDownload(i, downloadId);
  return {
    ok: true,
    bytes: Number.isFinite(reply.bytes) ? reply.bytes : decoded,
    sha256: typeof reply.sha256 === "string" ? reply.sha256 : undefined,
  };
}

/** Exact GA_MEDIA_WAIT reply shape: the caller only needs media and flags. */
function mediaOutcomeReply(outcome) {
  const value = isObject(outcome) ? outcome : {};
  return {
    ok: true,
    media: Array.isArray(value.media) ? value.media : [],
    flags: Array.isArray(value.flags) ? value.flags : [],
  };
}

function cancelMediaFallbackTimer() {
  if (mediaFallbackCancel === null) return;
  try {
    mediaFallbackCancel();
  } catch {
    // already fired
  }
  mediaFallbackCancel = null;
}

/** Cancel timer/attempt bookkeeping when a capture session is released. */
function clearMediaFallback(capture) {
  const snapshot = capture?.snapshot?.() ?? null;
  cancelMediaFallbackTimer();
  if (snapshot === null) {
    mediaFallbackAttempted.clear();
    return;
  }
  const prefix = `${snapshot.token}:`;
  for (const key of [...mediaFallbackAttempted]) {
    if (key.startsWith(prefix)) mediaFallbackAttempted.delete(key);
  }
}

/**
 * Last-resort materialization for a download slot whose click produced no
 * download: only an allowlisted https Gemini/media URL, only once per slot,
 * only after the fallback window, and only through downloads.download (never
 * fetch). A slot with no safe fallback is failed now instead of waiting out
 * the full per-kind capture timeout.
 */
async function maybeStartUrlFallbacks(capture, { force = false } = {}) {
  const snapshot = capture.snapshot();
  if (snapshot === null || capture !== mediaCapture) return;
  if (!force && now() - snapshot.startedAt < MEDIA_LIMITS.URL_FALLBACK_AFTER_MS) return;
  let changed = false;
  for (const slot of snapshot.slots) {
    if (capture !== mediaCapture) return;
    if (slot.mode !== "download" || slot.claimed || slot.terminal) continue;
    const key = `${snapshot.token}:${slot.i}`;
    if (mediaFallbackAttempted.has(key)) continue;
    mediaFallbackAttempted.add(key);
    changed = true;
    const url = slot.url;
    if (
      typeof url !== "string" ||
      !url.startsWith("https:") ||
      !isAllowedMediaUrl(url) ||
      !downloadsApi ||
      typeof downloadsApi.download !== "function"
    ) {
      capture.fail(slot.i, "media_download_failed");
      continue;
    }
    try {
      const downloadId = await callApi(downloadsApi, "download", {
        url,
        filename: mediaRelativePath({
          jobId: snapshot.jobId,
          index: slot.i,
          kind: slot.kind,
          mime: slot.mime,
          url,
        }),
        conflictAction: "uniquify",
        saveAs: false,
      });
      if (Number.isInteger(downloadId)) {
        capture.trackDownload(slot.i, downloadId);
      } else {
        capture.fail(slot.i, "media_download_failed");
      }
    } catch (error) {
      recordError(error);
      capture.fail(slot.i, "media_download_failed");
    }
  }
  if (changed && capture === mediaCapture) settleMediaCapture();
}

/**
 * Arm the one-shot URL fallback at startedAt + URL_FALLBACK_AFTER_MS when a
 * capture wait begins. If the click window already elapsed while the content
 * driver was clicking, run it now; otherwise the timer fires once at the due
 * time. The timer is cancelled when the session is released or expires.
 */
function scheduleMediaUrlFallback(capture, snapshot) {
  cancelMediaFallbackTimer();
  const dueAt = snapshot.startedAt + MEDIA_LIMITS.URL_FALLBACK_AFTER_MS;
  const delay = dueAt - now();
  if (delay <= 0) {
    void maybeStartUrlFallbacks(capture, { force: true }).catch(recordError);
    return;
  }
  mediaFallbackCancel = scheduleSoftTimer(delay, () => {
    mediaFallbackCancel = null;
    if (mediaCapture !== capture) return;
    void maybeStartUrlFallbacks(capture, { force: true }).catch(recordError);
  });
}

async function waitForMediaCapture(message) {
  const capture = mediaCapture;
  const snapshot = capture?.snapshot();
  if (capture === null || snapshot === null || message.token !== snapshot.token) {
    return { ok: false, error: "unknown_capture" };
  }
  const current = capture.outcome();
  if (!current.pending) return mediaOutcomeReply(current);
  if (mediaWaiter !== null) return { ok: false, error: "capture_busy" };

  scheduleMediaUrlFallback(capture, snapshot);

  const timeoutMs = clampInteger(message.timeoutMs, 1000, MEDIA_LIMITS.TIMEOUT_MS.hard + 2000, 31000);
  return new Promise((resolve) => {
    const waiter = {
      token: message.token,
      settled: false,
      resolve: (value) => {
        if (waiter.settled) return;
        waiter.settled = true;
        resolve(value);
      },
      cancel: null,
    };
    waiter.cancel = scheduleSoftTimer(timeoutMs, () => {
      const live = mediaCapture;
      if (live !== null && live.snapshot()?.token === waiter.token) {
        clearMediaFallback(live);
        const { cancelledIds } = live.expire();
        for (const id of cancelledIds) {
          void cancelDownload(id);
          void revokeBlobLease(id);
        }
      }
      if (mediaWaiter === waiter) mediaWaiter = null;
      waiter.resolve(
        live !== null ? mediaOutcomeReply(live.outcome()) : { ok: false, error: "unknown_capture" },
      );
    });
    mediaWaiter = waiter;
    // A slot may have settled between the first outcome() read and here.
    const latest = capture.outcome();
    if (!latest.pending) {
      mediaWaiter = null;
      waiter.cancel?.();
      waiter.resolve(mediaOutcomeReply(latest));
    }
  });
}

async function releaseMediaCapture(message) {
  const capture = mediaCapture;
  const snapshot = capture?.snapshot();
  if (capture === null || snapshot === null || message.token !== snapshot.token) {
    return { ok: false, error: "unknown_capture" };
  }
  const outcome = capture.outcome();
  if (mediaWaiter !== null && mediaWaiter.token === message.token) {
    const waiter = mediaWaiter;
    mediaWaiter = null;
    waiter.cancel?.();
    waiter.resolve(mediaOutcomeReply(outcome));
  }
  let cancelledIds = [];
  // A successful capture has no pending slot left, so it can be cleared
  // immediately. On a timeout without cancel, leave the session to expire so
  // in-flight downloads can still finish and be reported.
  if (message.cancel === true || !outcome.pending) {
    clearMediaFallback(capture);
    cancelledIds = capture.release().cancelledIds;
    mediaCapture = null;
    mediaFallbackAttempted.clear();
    if (mediaDeadlineCancel) {
      try {
        mediaDeadlineCancel();
      } catch {
        // already fired
      }
      mediaDeadlineCancel = null;
    }
    for (const id of cancelledIds) {
      await cancelDownload(id);
      await revokeBlobLease(id);
    }
  }
  return { ok: true, cancelled: cancelledIds.length > 0 };
}

function slotIndexForDownload(downloadId) {
  const snapshot = mediaCapture?.snapshot();
  if (!snapshot) return null;
  const slot = snapshot.slots.find((candidate) => candidate.downloadId === downloadId);
  return slot ? slot.i : null;
}

async function cancelDownload(id) {
  try {
    await callApi(downloadsApi, "cancel", id);
  } catch {
    // already complete, interrupted or gone
  }
}

async function removeDownloadArtifacts(id) {
  await cancelDownload(id);
  try {
    await callApi(downloadsApi, "removeFile", id);
  } catch {
    // file may not exist yet
  }
  try {
    await callApi(downloadsApi, "erase", { id });
  } catch {
    // already erased
  }
  await revokeBlobLease(id);
}

async function revokeBlobLease(downloadId) {
  blobMeta.delete(downloadId);
  const lease = blobLeases.get(downloadId);
  if (!lease) return;
  blobLeases.delete(downloadId);
  offscreenLeases = Math.max(0, offscreenLeases - 1);
  try {
    await sendOffscreenMessage(
      { target: "offscreen", type: "GA_BLOB_REVOKE", id: lease.offscreenId },
      5000,
    );
  } catch (error) {
    recordError(error);
  }
  if (offscreenLeases === 0) await closeOffscreenDocument();
}

/** Release a reserved lease that never became a blob URL. */
async function dropOffscreenLease() {
  offscreenLeases = Math.max(0, offscreenLeases - 1);
  if (offscreenLeases === 0) await closeOffscreenDocument();
}

async function finalizeDownloadedMedia(id) {
  const capture = mediaCapture;
  if (capture === null) return;
  let items;
  try {
    items = await callApi(downloadsApi, "search", { id });
  } catch (error) {
    recordError(error);
    return;
  }
  const item = Array.isArray(items) ? items.find((candidate) => candidate?.id === id) ?? items[0] : null;
  if (!isObject(item) || mediaCapture !== capture) return;
  const lease = blobLeases.get(id);
  const meta = capture.noteMetadata(id, item, { allowedBlobUrl: lease?.url ?? null });
  if (meta.accepted !== true) {
    if (meta.remove === true) await removeDownloadArtifacts(id);
    const index = slotIndexForDownload(id);
    if (index !== null) capture.fail(index, meta.flag ?? "media_capture_failed");
  } else {
    const blob = blobMeta.get(id);
    const index = slotIndexForDownload(id);
    if (blob && index !== null) capture.attachBlob(index, { ...blob, path: meta.path });
    blobMeta.delete(id);
  }
  if (blobLeases.has(id)) await revokeBlobLease(id);
}

async function handleDownloadChanged(delta) {
  const capture = mediaCapture;
  if (capture === null || !isObject(delta)) return;
  const noted = capture.noteDelta(delta);
  for (const id of noted.overLimit) {
    const index = slotIndexForDownload(id);
    await removeDownloadArtifacts(id);
    if (index !== null) capture.fail(index, "media_too_large");
  }
  for (const id of noted.interrupted) {
    const index = slotIndexForDownload(id);
    if (index !== null) capture.fail(index, "media_download_failed");
    await revokeBlobLease(id);
  }
  for (const id of noted.needsMetadata) {
    await finalizeDownloadedMedia(id);
  }
  settleMediaCapture();
}

async function expireCapture() {
  const capture = mediaCapture;
  if (capture === null) return;
  clearMediaFallback(capture);
  const { cancelledIds } = capture.expire();
  for (const id of cancelledIds) {
    await cancelDownload(id);
    await revokeBlobLease(id);
  }
  settleMediaCapture();
}

function settleMediaCapture() {
  const capture = mediaCapture;
  const waiter = mediaWaiter;
  if (capture === null || waiter === null) return;
  if (capture.snapshot()?.token !== waiter.token) return;
  const outcome = capture.outcome();
  if (outcome.pending) return;
  mediaWaiter = null;
  waiter.cancel?.();
  waiter.resolve(mediaOutcomeReply(outcome));
}

async function releaseMediaForTab(tabId) {
  const capture = mediaCapture;
  const snapshot = capture?.snapshot();
  if (capture === null || snapshot === null || snapshot.tabId !== tabId) return;
  const outcome = capture.outcome();
  if (mediaWaiter !== null && mediaWaiter.token === snapshot.token) {
    const waiter = mediaWaiter;
    mediaWaiter = null;
    waiter.cancel?.();
    waiter.resolve(mediaOutcomeReply(outcome));
  }
  clearMediaFallback(capture);
  const { cancelledIds } = capture.release();
  mediaCapture = null;
  mediaFallbackAttempted.clear();
  if (mediaDeadlineCancel) {
    try {
      mediaDeadlineCancel();
    } catch {
      // already fired
    }
    mediaDeadlineCancel = null;
  }
  for (const id of cancelledIds) {
    await cancelDownload(id);
    await revokeBlobLease(id);
  }
}

// ---------------------------------------------------------------------------
// Approval control plane (gemini.approve)
// ---------------------------------------------------------------------------

/**
 * The pending approval of a job, read from reducer/machine metadata (never
 * page text), or null when there is nothing this tool can resolve.
 */
function pendingApproval(rt) {
  if (rt === null || !isObject(rt.machine)) return null;
  const machine = rt.machine;
  const content = isObject(rt.contentApproval) ? rt.contentApproval : null;
  if (machine.task?.active && (machine.task.needsApproval === true || machine.task.phase === "needs_approval")) {
    return { kind: "task_approval", action: "approve_task", reducer: "approve" };
  }
  if (
    machine.deepResearch?.active &&
    (machine.deepResearch.needsApproval === true || machine.deepResearch.phase === "needs_approval")
  ) {
    return { kind: "deep_research_plan", action: "start_research", reducer: "approve" };
  }
  if (content !== null) {
    if (content.kind === "task_parked") return { kind: "task_parked", action: "resume_task", reducer: "resume" };
    if (content.kind === "task_approval") return { kind: "task_approval", action: "approve_task", reducer: "approve" };
    if (content.kind === "deep_research_plan") {
      return { kind: "deep_research_plan", action: "start_research", reducer: "approve" };
    }
  }
  if (machine.deepResearch?.needsApproval === true) {
    return { kind: "deep_research_plan", action: "start_research", reducer: "approve" };
  }
  if (machine.task?.needsApproval === true) {
    return { kind: "task_approval", action: "approve_task", reducer: "approve" };
  }
  return null;
}

/** True while a running turn owns the slot (as opposed to attention/terminal). */
function approvalWorkState(state) {
  return !isTerminal(state) && !ATTENTION_STATES.has(state) && state !== "queued";
}

/** Approval states that a positive content start event may still resolve. */
const APPROVAL_OBSERVATION_STATES = new Set([
  "sending",
  "awaiting_start",
  "clicked",
  "already_running",
  "approved",
  "uncertain",
]);

/** Drop stale attention metadata once the job has left attention. */
function clearAttentionMetadata(rt) {
  if (rt === null || !isObject(rt.machine)) return;
  if (rt.machine.state !== "needs_user" && rt.machine.state !== "parked") {
    rt.machine.attentionReason = null;
    rt.machine.parkedReason = null;
  }
}

/** The original attention request is closed; never push a duplicate late terminal to it. */
function syncPostAttentionDelivery(rt) {
  if (rt !== null && rt.requestClosed === true) rt.deliverToBridge = false;
}

/**
 * Apply the reducer transition for a resolved approval. Handles both the
 * Deep Research / Task approval reducer and the parked-task/auto-start resume
 * reducer; always leaves the job in a non-attention observing state when the
 * page control actually resumed it.
 */
async function applyApprovedTransition(rt, pending, observed = false) {
  if (rt === null || !isObject(rt.machine) || pending === null) return;
  ensureLongJobBudgets(rt, { rebaseStale: false });
  if (rt.machine.state === "parked") {
    await runJobEvent(rt, { type: "resume_parked" });
    if (isTerminal(rt.machine.state)) return;
  }
  if (pending.reducer === "resume" || pending.kind === "task_parked") {
    if (rt.machine.state === "needs_user") {
      await runJobEvent(rt, { type: "resume" });
    } else if (rt.machine.state === "parked") {
      await runJobEvent(rt, { type: "resume_parked" });
    }
  } else {
    await runJobEvent(rt, { type: "approve", observed: observed === true });
  }
  clearAttentionMetadata(rt);
  syncPostAttentionDelivery(rt);
}

/** Persist the fresh work deadline after an observed auto-start/resume. */
async function refreshWorkDeadline(rt) {
  ensureLongJobBudgets(rt, { rebaseStale: false });
  if (!isTerminal(rt.machine.state) && rt.machine.state !== "parked") {
    const info = deadlineFor(rt.machine, now());
    if (info !== null) rt.deadlineAt = info.at;
  }
  await persistJob(rt);
}

/** True when this job uses the long Task ceiling (Tasks or Deep Research). */
function jobIsLongRunning(rt) {
  if (rt === null) return false;
  if (rt.surface === "task" || rt.machine?.surface === "task") return true;
  if (rt.machine?.task?.active === true || rt.machine?.deepResearch?.active === true) return true;
  return requestsDeepResearch(rt.params?.tools);
}

function positiveBudget(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

/**
 * Upgrade an old persisted or restored long-running job (Task or Deep
 * Research, recognised from the persisted surface/tools/machine flags) to the
 * current long-job budgets. Background-only normalization keeps jobs.js pure
 * and lets a record created before the budget fix keep running instead of
 * being cut off by its stale 180 s chat ceiling or stall budget.
 */
function normalizeLongJobBudgets(rt, { at = now(), rebaseStale = false } = {}) {
  if (rt === null || !isObject(rt.machine) || !jobIsLongRunning(rt)) return false;
  const machine = rt.machine;
  const existing = isObject(machine.budgets) ? machine.budgets : {};
  const hard = DEFAULT_BUDGETS.ceilingHard;
  const taskCeiling = Math.min(
    hard,
    Math.max(DEFAULT_BUDGETS.taskCeiling, positiveBudget(existing.taskCeiling, 0)),
  );
  const chatCeiling = Math.min(
    hard,
    Math.max(taskCeiling, positiveBudget(existing.chatCeiling, 0)),
  );
  const thinkingStall = Math.min(
    hard,
    Math.max(taskCeiling, positiveBudget(existing.thinkingStall, 0)),
  );
  const streamingStall = Math.min(
    hard,
    Math.max(taskCeiling, positiveBudget(existing.streamingStall, 0)),
  );
  const needsUser = Math.min(
    hard,
    Math.max(DEFAULT_BUDGETS.needsUser, positiveBudget(existing.needsUser, 0)),
  );
  const taskApproval = Math.min(
    hard,
    Math.max(DEFAULT_BUDGETS.taskApproval, positiveBudget(existing.taskApproval, 0)),
  );
  const next = {
    ...existing,
    ceilingHard: hard,
    taskCeiling,
    chatCeiling,
    thinkingStall,
    streamingStall,
    needsUser,
    taskApproval,
  };
  const keys = [
    "ceilingHard",
    "taskCeiling",
    "chatCeiling",
    "thinkingStall",
    "streamingStall",
    "needsUser",
    "taskApproval",
  ];
  const changed = !isObject(machine.budgets) || keys.some((key) => existing[key] !== next[key]);
  if (!changed) return false;
  machine.budgets = next;

  // A one-time migration can find the old short ceiling already in the past
  // (for example a restored Deep Research job whose 180 s chat ceiling
  // elapsed). Re-anchor only the work/attention window so the long budget
  // actually applies; terminal/stale queued jobs are left to expire normally.
  if (rebaseStale && !isTerminal(machine.state) && machine.state !== "parked") {
    const info = deadlineFor(machine, at);
    if (info !== null && info.at <= at) {
      const state = machine.state;
      if (state === "needs_user") {
        machine.attentionAt = at;
        machine.lastActivityAt = at;
      } else if (state === "ambiguous") {
        machine.ambiguousAt = at;
        machine.lastActivityAt = at;
      } else if (
        state === "accepted" ||
        state === "thinking" ||
        state === "streaming" ||
        state === "settling"
      ) {
        machine.workAnchorAt = at;
        machine.lastActivityAt = at;
      }
    }
  }
  return true;
}

/** Normalize long-job budgets and keep rt.deadlineAt aligned when expanded. */
function ensureLongJobBudgets(rt, options = {}) {
  const at = now();
  if (!normalizeLongJobBudgets(rt, { rebaseStale: options.rebaseStale === true })) return false;
  if (!isTerminal(rt.machine.state) && rt.machine.state !== "parked") {
    const machine = rt.machine;
    const info = deadlineFor(machine, at);
    const taskCeiling = positiveBudget(machine.budgets?.taskCeiling, DEFAULT_BUDGETS.taskCeiling);
    const workAnchor = [machine.workAnchorAt, machine.submittedAt, machine.acceptedAt, machine.createdAt].find(
      (value) => typeof value === "number" && Number.isFinite(value),
    );
    const workDeadline = Number.isFinite(workAnchor) ? workAnchor + taskCeiling : null;
    let candidate = info !== null ? info.at : null;
    if (workDeadline !== null && (candidate === null || workDeadline > candidate)) {
      candidate = workDeadline;
    }
    if (candidate !== null) {
      rt.deadlineAt = Number.isFinite(rt.deadlineAt)
        ? Math.max(rt.deadlineAt, candidate)
        : candidate;
    }
  }
  return true;
}

/** True while a job is in an attention state that still expects observation. */
function isAwaitingApprovalStart(rt) {
  return (
    rt !== null &&
    rt.machine?.state === "needs_user" &&
    isObject(rt.approval) &&
    rt.approval.state === "awaiting_start"
  );
}

/** True when a needs_user job still has a live observation of an auto-start. */
function isObservingApprovalStart(rt) {
  return (
    isAwaitingApprovalStart(rt) &&
    (rt.approvalRequest !== null ||
      rt.approvalControlInFlight === true ||
      (slotIsActive(rt) && !rt.finalized))
  );
}

/**
 * A fresh observation deadline for a reattached approval. Never reuse the
 * original ask's absolute deadlineAt (it can already be in the past by the
 * time a plan is parked and approved): derive it from now and the job's own
 * work ceiling, covered by the current approval wait so a short configured
 * chat ceiling cannot cut off the approval outcome wait.
 */
function freshApprovalDeadlineAt(rt, ar) {
  const at = now();
  const budgets = {
    ...DEFAULT_BUDGETS,
    ...(isObject(rt.machine?.budgets) ? rt.machine.budgets : {}),
  };
  const ceiling = jobIsLongRunning(rt) ? budgets.taskCeiling : budgets.chatCeiling;
  const approvalBudget =
    isObject(ar) && typeof ar.waitMs === "number" && Number.isFinite(ar.waitMs)
      ? Math.max(0, ar.waitMs)
      : 0;
  const budget = Math.min(
    TIMEOUTS.hardCeiling,
    Math.max(1000, ceiling, approvalBudget),
  );
  return at + budget;
}

/**
 * Refresh a needs_user/reattached job's deadline before an approval click.
 * A resumed parked plan can re-enter needs_user with the old attentionAt,
 * which would make the attention watchdog fire immediately; reset that
 * anchor and re-arm from the fresh deadline.
 */
async function refreshApprovalDeadline(rt, ar) {
  ensureLongJobBudgets(rt, { rebaseStale: false });
  const at = now();
  if (rt.machine.state === "needs_user") {
    // deadlineFor anchors needs_user on lastActivityAt and clamps by
    // attentionAt; refresh both so the approval outcome window really starts
    // now instead of inheriting the old attention anchor.
    rt.machine.attentionAt = at;
    rt.machine.lastActivityAt = at;
  }
  rt.deadlineAt = freshApprovalDeadlineAt(rt, ar);
  await persistJob(rt);
  if (!isTerminal(rt.machine.state) && rt.machine.state !== "parked") {
    await armPersistedDeadline(rt);
  }
}

function pushApprovalHistory(rt, entry) {
  const history = Array.isArray(rt.approvalHistory) ? rt.approvalHistory : [];
  history.push({
    kind: typeof entry.kind === "string" ? entry.kind.slice(0, 64) : "unknown",
    action: typeof entry.action === "string" ? entry.action.slice(0, 32) : "approve",
    at: now(),
    outcome: typeof entry.outcome === "string" ? entry.outcome.slice(0, 64) : "result",
  });
  rt.approvalHistory = history.slice(-MAX_APPROVAL_HISTORY);
}

function clearApprovalTimers(ar) {
  if (!isObject(ar)) return;
  if (typeof ar.outcomeTimer === "function") {
    try {
      ar.outcomeTimer();
    } catch {
      // already fired
    }
    ar.outcomeTimer = null;
  }
  if (typeof ar.requestTimer === "function") {
    try {
      ar.requestTimer();
    } catch {
      // already fired
    }
    ar.requestTimer = null;
  }
}

/** Withdraw an approval that has not reached the page yet (no click after an answer). */
function withdrawApproval(rt) {
  const ar = rt.approvalRequest;
  if (ar === null) return;
  // Once GA_APPROVE is on the wire the click may have landed: never mark it
  // withdrawn. The late response still gets processed (no duplicate click).
  if (ar.approvalDispatched === true) return;
  ar.cancelled = true;
  if (!slotIsActive(rt)) {
    const index = queue.indexOf(rt.id);
    if (index >= 0) queue.splice(index, 1);
    rt.approvalControlInFlight = false;
  }
}

/** Arm the bounded outcome wait; only called after GA_APPROVE was classified. */
function armApprovalOutcome(rt) {
  const ar = rt.approvalRequest;
  if (ar === null || ar.responded || ar.cancelled || ar.outcomeTimer) return;
  if (ar.waitMs <= 0) {
    void onApprovalBound(rt, ar, "outcome_wait").catch(recordError);
    return;
  }
  ar.outcomeTimer = scheduleSoftTimer(ar.waitMs, () => {
    ar.outcomeTimer = null;
    void onApprovalBound(rt, ar, "outcome_wait").catch(recordError);
  });
}

async function onApprovalBound(rt, ar, reason) {
  if (ar === null || ar.responded || ar.cancelled || rt.approvalRequest !== ar) return;
  if (ar.approvalDispatched !== true) withdrawApproval(rt);
  let envelope = buildResultEnvelope(rt);
  envelope.flags = [...new Set([...(envelope.flags ?? []), "wait_timeout"])];
  if (approvalWorkState(rt.machine.state) || isObservingApprovalStart(rt)) {
    envelope.state = "generating";
    envelope.flags = [...new Set([...envelope.flags, "soft_wait"])];
  }
  await respondApprovalOutcome(rt, { envelope, reason });
}

/** Release the execution slot after an approval call has been answered. */
function releaseApprovalSlot(rt) {
  // The control call is still driving (preparing/sending/awaiting a reply):
  // keep the slot and any live observation until it finishes.
  if (rt.approvalControlInFlight === true) return;
  if (approvalWorkState(rt.machine.state)) return;
  // A content observation waiting for Gemini's delayed auto-start is still
  // live even though the machine is in needs_user: do not detach it when an
  // approval outcome wait expires; it transitions on the next state event or
  // parks at its attention deadline.
  if (isAwaitingApprovalStart(rt) && slotIsActive(rt)) return;
  if (rt.requestClosed === true) rt.deliverToBridge = false;
  if (ATTENTION_STATES.has(rt.machine.state) && Number.isInteger(rt.tabId)) {
    // Do not leave an observation session behind that would block the next
    // job: detach it without touching Gemini.
    void tabSend(
      rt.tabId,
      { type: "GA_DETACH", jobId: rt.id },
      { name: `detach:${rt.id}:approval`, timeoutMs: 5000 },
    );
  }
  releaseJobSlot(rt);
}

/**
 * Single-response guard for an approval call. Either an envelope or a typed
 * error is sent exactly once, then the slot is released unless the reattached
 * turn is still running.
 */
async function respondApprovalOutcome(rt, { envelope = null, error = null, reason = null } = {}) {
  const ar = rt.approvalRequest;
  if (ar === null || ar.responded) return;
  ar.responded = true;
  clearApprovalTimers(ar);
  removeResultWaiter(rt.id, ar.waiter);
  rt.approvalRequest = null;
  pushApprovalHistory(rt, {
    kind: rt.approval?.kind ?? "unknown",
    action: ar.action,
    outcome: error !== null ? error.code : envelope?.state ?? reason ?? "result",
  });
  if (error !== null) {
    await respondBridgeError(
      ar.requestId,
      error.code,
      typeof error.message === "string" ? error.message : "approval failed",
      isObject(error.detail) ? error.detail : undefined,
    );
  } else if (envelope !== null) {
    await respondBridgeResult(ar.requestId, envelope);
  }
  await persistJob(rt);
  broadcast();
  releaseApprovalSlot(rt);
}

async function respondApprovalError(rt, error) {
  await respondApprovalOutcome(rt, { error });
}

/** A waiter resolved by terminal/attention: keep that state, soften work states. */
async function respondApprovalFromResolved(rt, ar, envelope) {
  if (ar === null || ar.responded || rt.approvalRequest !== ar) return;
  let final;
  if (isTerminal(rt.machine.state) || ATTENTION_STATES.has(rt.machine.state)) {
    // Page the full durable answer rather than the preview the resolve path
    // happened to build.
    final = await pagedResultEnvelope(
      rt,
      0,
      Number.isInteger(ar.maxBytes) ? ar.maxBytes : DEFAULT_PREVIEW_BYTES,
    );
  } else {
    final = isObject(envelope) ? envelope : buildResultEnvelope(rt);
    final = { ...final, state: "generating" };
    final.flags = [...new Set([...(final.flags ?? []), "soft_wait"])];
  }
  await respondApprovalOutcome(rt, { envelope: final });
}

async function failApprovalRequest(rt, error) {
  if (rt.approvalRequest !== null) {
    await respondApprovalError(rt, {
      code: error instanceof BackgroundError ? error.code : "internal_error",
      message: errorText(error),
      detail: { job_id: rt.id, state: mapProtocolState(rt.machine.state), retryable: true },
    });
    return;
  }
  releaseApprovalSlot(rt);
}

function createApprovalRequest(rt, frame, params, pending, options = {}) {
  const waitMs = clampInteger(
    typeof params.wait_s === "number"
      ? Math.max(WAIT_DEFAULTS.minimum, params.wait_s * 1000)
      : APPROVAL_WAIT_DEFAULT_MS,
    0,
    Math.min(APPROVAL_WAIT_MAX_MS, TIMEOUTS.hardCeiling),
    APPROVAL_WAIT_DEFAULT_MS,
  );
  const requestDeadlineAt = Number.isFinite(frame?.deadlineMs)
    ? now() + Math.max(1, Math.trunc(frame.deadlineMs) - APPROVAL_REQUEST_MARGIN_MS)
    : now() + Math.min(APPROVAL_WAIT_MAX_MS, TIMEOUTS.hardCeiling);
  const suppliedIntent =
    isObject(options) && typeof options.intentId === "string" && options.intentId.length > 0
      ? options.intentId
      : null;
  const ar = {
    requestId: frame.id,
    action: params.action,
    waitMs,
    maxBytes: params.max_chars,
    // Reuse the persisted intent when retrying an approval whose click may
    // already have reached the page, so content dedupes instead of clicking twice.
    intentId: suppliedIntent ?? `ai_${randomId(8)}`,
    deadlineAt: requestDeadlineAt,
    responded: false,
    cancelled: false,
    approvalDispatched: false,
    approvalSent: false,
    lastProgressState: null,
    outcomeTimer: null,
    requestTimer: null,
    waiter: null,
    pendingKind: pending.kind,
  };
  ar.waiter = {
    requestId: frame.id,
    source: "approve",
    settled: false,
    respond: (envelope) => {
      void respondApprovalFromResolved(rt, ar, envelope).catch(recordError);
    },
    cancel: () => clearApprovalTimers(ar),
  };
  addResultWaiter(rt.id, ar.waiter);
  ar.requestTimer = scheduleSoftTimer(Math.max(1, requestDeadlineAt - now()), () => {
    ar.requestTimer = null;
    void onApprovalBound(rt, ar, "request_deadline").catch(recordError);
  });
  return ar;
}

async function handleApproveRequest(frame) {
  await ensureReady();
  const params = isObject(frame?.params) ? frame.params : {};
  const validation = validateRequestParams(METHODS.APPROVE, params);
  if (!validation.ok) {
    safeBridgeSend(() =>
      bridge.sendError({ id: frame.id, code: validation.error, message: validation.message }),
    );
    return;
  }
  const normalized = normalizeApproveParams(params);
  const rt = await findJobByAnyId(normalized.job_id);
  if (rt === null) {
    safeBridgeSend(() =>
      bridge.sendError({
        id: frame.id,
        code: "bad_request",
        message: "unknown job",
        detail: { job_id: normalized.job_id },
      }),
    );
    return;
  }
  if (isTerminal(rt.machine.state)) {
    const envelope = await pagedResultEnvelope(rt, 0, normalized.max_chars);
    envelope.flags = [...new Set([...(envelope.flags ?? []), "already_terminal"])];
    safeBridgeSend(() => bridge.sendResult({ id: frame.id, result: envelope }));
    return;
  }
  if (rt.machine.state === "ambiguous") {
    safeBridgeSend(() =>
      bridge.sendError({
        id: frame.id,
        code: "ambiguous_submit",
        message: "the job is ambiguous; reconcile it before approving",
        detail: { job_id: rt.id, state: "ambiguous" },
      }),
    );
    return;
  }
  if (rt.approvalRequest !== null && !rt.approvalRequest.responded) {
    safeBridgeSend(() =>
      bridge.sendError({
        id: frame.id,
        code: "busy",
        message: "an approval request is already in flight for this job",
        detail: { job_id: rt.id, state: mapProtocolState(rt.machine.state) },
      }),
    );
    return;
  }
  const pending = pendingApproval(rt);
  if (pending === null) {
    const generic = isObject(rt.contentApproval) && rt.contentApproval.kind === "generic";
    if (generic) {
      safeBridgeSend(() =>
        bridge.sendError({
          id: frame.id,
          code: "approval_required",
          message: "this job needs a human decision in Gemini",
          detail: {
            job_id: rt.id,
            state: mapProtocolState(rt.machine.state),
            reason: "manual_action",
            retryable: false,
          },
        }),
      );
      return;
    }
    const envelope = buildResultEnvelope(rt);
    envelope.flags = [...new Set([...(envelope.flags ?? []), "nothing_to_approve"])];
    safeBridgeSend(() => bridge.sendResult({ id: frame.id, result: envelope }));
    return;
  }

  ensureLongJobBudgets(rt, { rebaseStale: false });
  // Reuse a prior persisted intent when its click may already have landed
  // (worker restart/uncertain) so a retry never clicks the control twice.
  const prior = isObject(rt.approval) ? rt.approval : null;
  let reusedIntentId = null;
  if (
    prior !== null &&
    typeof prior.intentId === "string" &&
    prior.intentId.length > 0 &&
    prior.action === normalized.action &&
    prior.kind === pending.kind &&
    ["sending", "clicked", "already_running", "approved", "uncertain"].includes(prior.state)
  ) {
    reusedIntentId = prior.intentId;
  }
  rt.approvalRequest = createApprovalRequest(rt, frame, normalized, pending, {
    intentId: reusedIntentId,
  });
  rt.approvalControlInFlight = true;
  // An approval is active work on an attention job: refresh the attention
  // anchor/deadline now so a stale needs_user deadline cannot expire while
  // the tab is being prepared and the control is being clicked.
  if (rt.machine.state === "needs_user") {
    await refreshApprovalDeadline(rt, rt.approvalRequest);
  }
  if (!activeSlots.has(rt.id) && !queue.includes(rt.id)) queue.push(rt.id);
  await sendProgressFor(rt);
  dispatchNext();
}

function resolveApprovalConversationUrl(rt) {
  if (isGeminiUrl(rt.machine.conversationUrl)) return rt.machine.conversationUrl;
  const cached = lookupConversation(rt.machine.conversationId);
  if (cached !== null) return cached.url;
  if (typeof rt.machine.conversationId === "string" && rt.machine.conversationId.length > 0) {
    return `https://gemini.google.com/app/${encodeURIComponent(rt.machine.conversationId)}`;
  }
  return null;
}

/**
 * Ensure the extension-owned tab and put it on the job's own conversation.
 * No surface, mode, tool or editor work: approval must never resend a prompt.
 */
async function prepareApprovalTab(rt, slot = null) {
  const tabId = Number.isInteger(slot?.tabId) ? slot.tabId : rt.tabId;
  if (!Number.isInteger(tabId)) throw new BackgroundError("tab_missing", "no Gemini tab leased");
  if (!stillActive(rt)) return null;
  let tab = await readTab(tabId);
  if (tab === null) {
    if (tabPool.get(tabId)?.leaseJobId === rt.id) tabPool.delete(tabId);
    throw new BackgroundError("tab_missing", "the Gemini tab was closed");
  }
  const entry = tabPool.get(tabId) ?? registerTabPoolEntry(tab);
  if (entry) {
    if (Number.isInteger(tab.windowId)) entry.windowId = tab.windowId;
    if (Number.isInteger(tab.groupId) && tab.groupId >= 0) entry.groupId = tab.groupId;
  }
  if (!stillActive(rt)) return null;

  const targetUrl = resolveApprovalConversationUrl(rt);
  if (targetUrl === null) {
    throw new BackgroundError("conversation_not_found", "the job conversation is not tracked");
  }
  if (targetUrl !== tab.url) {
    try {
      tab = await navigateTab({ api, tabId: tab.id, url: targetUrl });
    } catch (error) {
      throw new BackgroundError("tab_missing", errorText(error));
    }
    if (!stillActive(rt)) return null;
    const error = await waitForTabComplete(tab.id, TIMEOUTS.input);
    if (error) throw error;
  } else if (typeof tab.status === "string" && tab.status !== "complete") {
    const error = await waitForTabComplete(tab.id, TIMEOUTS.input);
    if (error) throw error;
  }
  if (!stillActive(rt)) return null;

  const fresh = (await readTab(tab.id)) ?? tab;
  updateTabState(fresh, {
    conversationId: rt.machine.conversationId ?? undefined,
  });
  if (!isGeminiUrl(fresh.url)) {
    const status = geminiStatusForUrl(fresh.url);
    if (entry) entry.geminiStatus = status;
    if (fresh.id === uiState.tabId) uiState.geminiStatus = status;
    const code = status === "captcha_required" ? "captcha_required" : "login_required";
    throw new BackgroundError(code, `Gemini tab shows ${shortUrl(fresh.url) || "another page"}`);
  }
  if (entry) entry.geminiStatus = "ready";
  const health = await tabSend(
    fresh.id,
    { type: "GA_PING" },
    { name: `ping:${rt.id}:approve`, timeoutMs: TAB_PING_TIMEOUT_MS },
  );
  if (health?.ok === true) noteTabHealth(fresh.id, health.health);
  await persistPoolSession();
  broadcast();
  return fresh;
}

/**
 * Exact GA_APPROVE contract: no prompt, no surface/tool/editor fields.
 * `action` stays the caller's approve/reject decision; `approvalKind` tells
 * content which control/observation (plan, task approval, parked task) it is.
 * `deadlineAt` is always the freshly refreshed bound, never the original
 * ask's stale absolute deadline.
 */
function buildApproveMessage(rt, pending, ar, deadlineAt) {
  const message = {
    type: "GA_APPROVE",
    jobId: rt.id,
    intentId: ar.intentId,
    action: ar.action,
    approvalKind: pending.kind,
    surface: rt.surface === "task" ? "task" : "chat",
    seqBase: rt.lastSeq,
  };
  const bound = Number.isFinite(deadlineAt) ? deadlineAt : rt.deadlineAt;
  if (Number.isFinite(bound)) message.deadlineAt = bound;
  if (Number.isInteger(ar.maxBytes)) message.maxAnswerBytes = ar.maxBytes;
  return message;
}

/**
 * Click the pending approval at most once, on the job's own conversation,
 * then resume observation on the same job id and sequence.
 */
async function runApproval(rt, slot = null) {
  const ar = rt.approvalRequest;
  if (ar === null || ar.responded || ar.cancelled) {
    rt.approvalControlInFlight = false;
    if (slotIsActive(rt) && !approvalWorkState(rt.machine.state) && !isAwaitingApprovalStart(rt)) {
      releaseJobSlot(rt);
    }
    return;
  }
  rt.approvalControlInFlight = true;
  try {
    let pending = pendingApproval(rt);
    if (pending === null) {
      const envelope = buildResultEnvelope(rt);
      envelope.flags = [...new Set([...(envelope.flags ?? []), "nothing_to_approve"])];
      await respondApprovalOutcome(rt, { envelope });
      return;
    }

    ensureLongJobBudgets(rt, { rebaseStale: false });

    // A parked job is resumed first; the approval metadata survives the park.
    if (rt.machine.state === "parked") {
      await runJobEvent(rt, { type: "resume_parked" });
      if (isTerminal(rt.machine.state)) {
        await persistJob(rt);
        await settleIfNeeded(rt);
        return;
      }
      await refreshApprovalDeadline(rt, ar);
      const resumedPending = pendingApproval(rt);
      if (resumedPending !== null) pending = resumedPending;
    }

    // Write-ahead intent: persisted before tab preparation/GA_APPROVE so a
    // worker death can never retry with a fresh intent id over a landed click.
    rt.approval = {
      intentId: ar.intentId,
      action: ar.action,
      contentAction: pending.action,
      kind: pending.kind,
      state: "sending",
      at: now(),
      clickedAt: null,
      clicked: false,
    };
    await persistJob(rt);

    let tab = null;
    try {
      const approvalTabId = Number.isInteger(slot?.tabId) ? slot.tabId : rt.tabId;
      const outcome = await withWatchdogDeadline(
        serializePrepareForTab(approvalTabId, () => prepareApprovalTab(rt, slot)),
        `job:${rt.id}:approval-tab`,
        TIMEOUTS.input,
      );
      if (outcome.timedOut) throw new BackgroundError("timeout", "approval tab preparation timed out");
      if (outcome.error) throw outcome.error;
      tab = outcome.value;
    } catch (error) {
      const code = error instanceof BackgroundError ? error.code : "tab_missing";
      await respondApprovalError(rt, {
        code: mapErrorCode(code),
        message: errorText(error),
        detail: { job_id: rt.id, state: mapProtocolState(rt.machine.state), retryable: true },
      });
      return;
    }
    if (
      tab === null ||
      !stillActive(rt) ||
      ar.cancelled ||
      (ar.responded && ar.approvalDispatched !== true)
    ) {
      if (ar.responded || ar.cancelled) return;
      await respondApprovalError(rt, {
        code: "cancelled",
        message: "the job was cancelled during approval",
        detail: { job_id: rt.id, state: mapProtocolState(rt.machine.state) },
      });
      return;
    }

    await refreshApprovalDeadline(rt, ar);
    const approveDeadlineAt = rt.deadlineAt;

    let response = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (ar.cancelled || (ar.responded && ar.approvalDispatched !== true)) return;
      ar.approvalDispatched = true;
      response = await tabSend(tab.id, buildApproveMessage(rt, pending, ar, approveDeadlineAt), {
        name: `approve:${rt.id}:${attempt}`,
        timeoutMs: TIMEOUTS.input,
      });
      if (
        response?.ok === false &&
        response?.error?.code === "busy" &&
        response?.error?.activeJobId === rt.id
      ) {
        // A stale observation session still owns the driver: detach it once,
        // then retry the same intent (the content dedupes by intent id).
        await tabSend(
          tab.id,
          { type: "GA_DETACH", jobId: rt.id },
          { name: `detach:${rt.id}:approve`, timeoutMs: 5000 },
        );
        continue;
      }
      break;
    }
    ar.approvalSent = true;

    if (response?.ok === true) {
      const clicked = response.clicked === true;
      const alreadyRunning = response.alreadyRunning === true;
      const startDisabled = response.startDisabled === true;

      if (ar.action === "reject" || response.rejected === true) {
        await enqueueJobOp(rt, async () => {
          if (rt.approval !== null) {
            rt.approval.clicked = clicked;
            rt.approval.clickedAt = clicked ? now() : null;
            rt.approval.state = "rejected";
          }
          await persistJob(rt);
          await runJobEvent(rt, { type: "cancel", reason: "approval_rejected" });
          await settleIfNeeded(rt);
        });
        if (rt.approvalRequest !== null && !rt.approvalRequest.responded) {
          const envelope = buildResultEnvelope(rt);
          envelope.flags = [...new Set([...(envelope.flags ?? []), "rejected"])];
          await respondApprovalOutcome(rt, { envelope });
        }
        return;
      }

      if (clicked || alreadyRunning) {
        await enqueueJobOp(rt, async () => {
          if (rt.approval !== null) {
            rt.approval.clicked = clicked;
            rt.approval.clickedAt = clicked ? now() : null;
            rt.approval.state = clicked ? "clicked" : "already_running";
          }
          await persistJob(rt);
          if (rt.machine.state === "needs_user" || rt.machine.state === "parked") {
            const currentPending = pendingApproval(rt) ?? pending;
            await applyApprovedTransition(rt, currentPending, true);
          } else {
            // A content state event (auto-start) already moved the job out of
            // attention while GA_APPROVE was in flight; record it without
            // regressing the machine state.
            if (rt.approval !== null) rt.approval.state = "approved";
            clearAttentionMetadata(rt);
          }
          rt.contentApproval = null;
          syncPostAttentionDelivery(rt);
          await refreshApprovalDeadline(rt, ar);
        });
        armApprovalOutcome(rt);
        await settleIfNeeded(rt);
        return;
      }

      // Start disabled or no click yet: the content keeps observing and may
      // click once during its grace. The first positive start event records
      // the approval (noteObservedApprovalStart), never a second click.
      await enqueueJobOp(rt, async () => {
        if (rt.approval !== null) {
          rt.approval.clicked = clicked;
          rt.approval.clickedAt = clicked ? now() : null;
        }
        if (rt.machine.state === "needs_user" || rt.machine.state === "parked") {
          if (rt.approval !== null) rt.approval.state = "awaiting_start";
        } else {
          if (rt.approval !== null) rt.approval.state = "approved";
          clearAttentionMetadata(rt);
        }
        await persistJob(rt);
      });
      if (rt.machine.state === "needs_user" || rt.machine.state === "parked") {
        armApprovalOutcome(rt);
      } else {
        await refreshApprovalDeadline(rt, ar);
        await settleIfNeeded(rt);
      }
      void startDisabled;
      return;
    }

    const error = isObject(response?.error) ? response.error : {};
    if (response?.timedOut === true || error.code === "timeout") {
      await enqueueJobOp(rt, async () => {
        if (rt.approval !== null) rt.approval.state = "uncertain";
        await persistJob(rt);
      });
      if (rt.approvalRequest !== null && !rt.approvalRequest.responded) {
        await respondApprovalError(rt, {
          code: "timeout",
          message: "the approval click could not be confirmed",
          detail: { job_id: rt.id, state: mapProtocolState(rt.machine.state), retryable: true },
        });
      }
      return;
    }
    await enqueueJobOp(rt, async () => {
      if (rt.approval !== null) rt.approval.state = "failed";
      await persistJob(rt);
    });
    if (rt.approvalRequest !== null && !rt.approvalRequest.responded) {
      await respondApprovalError(rt, {
        code: mapErrorCode(typeof error.code === "string" ? error.code : "internal_error"),
        message: typeof error.message === "string" ? error.message : "approval failed",
        detail: {
          job_id: rt.id,
          state: mapProtocolState(rt.machine.state),
          retryable: error.retryable === true,
        },
      });
    }
  } finally {
    rt.approvalControlInFlight = false;
    if (
      rt.approvalRequest === null ||
      rt.approvalRequest.responded ||
      rt.approvalRequest.cancelled
    ) {
      if (
        slotIsActive(rt) &&
        !approvalWorkState(rt.machine.state) &&
        !isAwaitingApprovalStart(rt)
      ) {
        releaseApprovalSlot(rt);
      }
    }
  }
}

/**
 * A positive thinking/streaming event after GA_APPROVE means Gemini started
 * the plan/task on its own or after a late click: record the approval without
 * clicking again. Outside an approval call it also records a genuine Deep
 * Research auto-start that followed a requires_action result, so the job
 * leaves needs_user and keeps observing instead of being killed by a stale
 * attention window.
 */
async function noteObservedApprovalStart(rt) {
  if (rt === null || !isObject(rt.machine)) return;
  const state = rt.machine.state;
  if (state !== "needs_user" && state !== "parked") return;
  const pending = pendingApproval(rt);
  if (pending === null) return;
  const ar = rt.approvalRequest;
  const arActive = ar !== null && !ar.responded && !ar.cancelled;
  const approvalState = isObject(rt.approval) ? rt.approval.state : null;

  if (arActive) {
    if (!APPROVAL_OBSERVATION_STATES.has(approvalState)) return;
    if (rt.approval !== null) {
      rt.approval.state = "approved";
      rt.approval.clickedAt = rt.approval.clickedAt ?? now();
    }
    ensureLongJobBudgets(rt, { rebaseStale: false });
    await applyApprovedTransition(rt, pending, true);
    rt.contentApproval = null;
    syncPostAttentionDelivery(rt);
    await refreshApprovalDeadline(rt, ar);
    return;
  }

  if (state !== "needs_user") return;

  if (pending.reducer === "resume" || pending.kind === "task_parked") {
    if (!APPROVAL_OBSERVATION_STATES.has(approvalState)) return;
    if (rt.approval !== null) rt.approval.state = "approved";
    ensureLongJobBudgets(rt, { rebaseStale: false });
    await applyApprovedTransition(rt, pending, true);
    rt.contentApproval = null;
    syncPostAttentionDelivery(rt);
    await refreshWorkDeadline(rt);
    return;
  }

  if (pending.kind !== "deep_research_plan") return;
  // Tasks never auto-approve: only an explicit approve moves a Task forward.
  if (rt.surface === "task" || rt.machine.surface === "task") return;
  ensureLongJobBudgets(rt, { rebaseStale: false });
  if (APPROVAL_OBSERVATION_STATES.has(approvalState)) {
    if (rt.approval !== null) rt.approval.state = "approved";
    await applyApprovedTransition(rt, pending, true);
  } else {
    await runJobEvent(rt, { type: "auto_start" });
    clearAttentionMetadata(rt);
  }
  rt.contentApproval = null;
  syncPostAttentionDelivery(rt);
  await refreshWorkDeadline(rt);
}

/** On wake, detach a lingering content session that still reports this job. */
async function detachStaleContentSession(rt) {
  if (!Number.isInteger(rt.tabId)) return;
  const tab = await readTab(rt.tabId);
  if (tab === null || !isGeminiUrl(tab.url)) return;
  const response = await tabSend(
    rt.tabId,
    { type: "GA_PING" },
    { name: `ping:${rt.id}:reconcile`, timeoutMs: TAB_PING_TIMEOUT_MS },
  );
  const health = isObject(response?.health) ? response.health : null;
  if (response?.ok === true && health !== null && health.activeJobId === rt.id) {
    await tabSend(
      rt.tabId,
      { type: "GA_DETACH", jobId: rt.id },
      { name: `detach:${rt.id}:reconcile`, timeoutMs: 5000 },
    );
  }
}

// ---------------------------------------------------------------------------
// Cancellation and kill switch
// ---------------------------------------------------------------------------

async function cancelJobInternal(jobId, reason, { silentBridge = false, dispatch = true } = {}) {
  const rt = jobs.get(jobId);
  if (!rt) return { ok: false, error: "unknown_job" };
  if (isTerminal(rt.machine.state)) return { ok: true, already: true, state: rt.machine.state };
  clearPromptSoftRelease(rt);

  await enqueueJobOp(rt, async () => {
    if (silentBridge) rt.requestClosed = true;
    await runJobEvent(rt, { type: "cancel", reason });
    await settleIfNeeded(rt);
  }).catch(recordError);

  const index = queue.indexOf(jobId);
  if (index >= 0) queue.splice(index, 1);
  if (dispatch) dispatchNext();
  broadcast();
  return { ok: true, state: rt.machine.state };
}

async function cancelJobById(jobId, reason) {
  const rt = await findJobByAnyId(jobId);
  if (rt === null) return { ok: false, error: "unknown_job" };
  const outcome = await cancelJobInternal(rt.id, reason);
  return { ...outcome, state: snapshotState() };
}

async function stopAll() {
  const ids = new Set(queue);
  for (const id of activeSlots.keys()) {
    const rt = jobs.get(id);
    if (rt && !isTerminal(rt.machine.state)) ids.add(id);
  }
  if (ids.size === 0 && settings.paused) {
    return { ok: true, noop: true, state: snapshotState() };
  }
  // The kill switch always stops work locally; only the durable setting and
  // its SETTINGS_CHANGED broadcast depend on the write succeeding.
  settings = { ...settings, paused: true };
  let persisted = false;
  try {
    await store.saveSettings(serializeSettings());
    persisted = true;
  } catch (error) {
    recordError(error);
  }
  queue.length = 0;
  for (const id of ids) {
    await cancelJobInternal(id, "kill_switch", { dispatch: false });
  }
  broadcast({ settingsChanged: persisted });
  return { ok: true, cancelled: ids.size, persisted, state: snapshotState() };
}

async function clearQueue() {
  const ids = [...queue];
  queue.length = 0;
  for (const id of ids) {
    await cancelJobInternal(id, "queue_cleared", { dispatch: false });
  }
  broadcast();
  return { ok: true, state: snapshotState() };
}

// ---------------------------------------------------------------------------
// Tabs events
// ---------------------------------------------------------------------------

function handleTabRemoved(tabId, removeInfo) {
  // Resolve load waiters synchronously (init may be waiting on them).
  const waiter = pendingTabWaits.get(tabId);
  if (waiter) {
    pendingTabWaits.delete(tabId);
    waiter.reject(new BackgroundError("tab_missing", "tab was closed"));
  }

  const affected = [...jobs.values()].filter(
    (rt) => rt.tabId === tabId && !isTerminal(rt.machine.state),
  );
  const wasUiTab = tabId === uiState.tabId;
  const wasPoolTab = tabPool.has(tabId);
  if (wasPoolTab) tabPool.delete(tabId);
  if (wasUiTab) {
    uiState.tabId = null;
    uiState.groupId = null;
    uiState.url = null;
    uiState.geminiStatus = "unknown";
  }
  if (affected.length === 0 && !wasUiTab && !wasPoolTab) return;
  if (wasPoolTab) syncActiveAlias();

  void ensureReady()
    .then(async () => {
      if (mediaCapture !== null && mediaCapture.snapshot()?.tabId === tabId) {
        await releaseMediaForTab(tabId);
      }
      for (const rt of affected) {
        rt.tabId = null;
        // A server-side Task / Deep Research job continues without the tab:
        // keep it resumable instead of failing it, and close any approval call.
        if (rt.approvalRequest !== null) {
          await respondApprovalError(rt, {
            code: "tab_missing",
            message: "the Gemini tab was closed",
            detail: { job_id: rt.id, state: mapProtocolState(rt.machine.state), retryable: true },
          });
        }
        if (rt.machine.state === "needs_user" || rt.machine.state === "parked") {
          await persistJob(rt);
          releaseJobSlot(rt);
          continue;
        }
        await queueJobEvent(rt, {
          type: "fail",
          code: "tab_missing",
          definitive: true,
          reason: "tab_closed",
        });
      }
      if (tabPool.size === 0) {
        await store.deleteSessionState(SESSION_TAB_KEY).catch(() => {});
        lastPersistedPool = "";
      } else {
        await persistPoolSession({ force: true });
      }
      syncActiveAlias();
      broadcast();
      dispatchNext();
    })
    .catch(recordError);
  void removeInfo;
}

function handleTabUpdated(tabId, changeInfo, tab) {
  // Resolve load waiters synchronously: during initialization this listener
  // must never wait on ensureReady() (reconcile can be waiting on it).
  const waiter = pendingTabWaits.get(tabId);
  if (waiter && changeInfo?.status === "complete") {
    pendingTabWaits.delete(tabId);
    waiter.resolve();
  }

  const entry = tabPool.get(tabId) ?? null;
  const affected = [...jobs.values()].filter(
    (rt) => rt.tabId === tabId && !isTerminal(rt.machine.state),
  );
  if (!entry && affected.length === 0 && tabId !== uiState.tabId) return;
  if (entry && isObject(tab)) {
    updatePoolEntryFromTab({ ...tab, id: tabId });
  } else if (!entry && tabId === uiState.tabId && isObject(tab)) {
    // Legacy single-tab fallback before the pool was restored.
    updateTabState({ ...tab, id: tabId });
  }
  if (entry && typeof changeInfo?.url === "string") {
    entry.url = changeInfo.url;
    entry.conversationId = conversationIdFromUrl(changeInfo.url);
    entry.geminiStatus = geminiStatusForUrl(changeInfo.url);
    if (tabId === uiState.tabId) {
      uiState.url = changeInfo.url;
      updateGeminiStatusFromUrl(changeInfo.url);
    }
  } else if (typeof changeInfo?.url === "string" && tabId === uiState.tabId) {
    updateGeminiStatusFromUrl(changeInfo.url);
  }

  void ensureReady()
    .then(async () => {
      if (typeof changeInfo?.url === "string") {
        for (const rt of affected) {
          await enqueueJobOp(rt, async () => {
            const before = rt.machine.conversationId;
            const beforeUrl = rt.machine.conversationUrl;
            noteConversationFromUrl(rt, changeInfo.url);
            if (rt.machine.conversationId !== before || rt.machine.conversationUrl !== beforeUrl) {
              await persistJob(rt);
            }
          }).catch(recordError);
        }
      }
      if (tab?.discarded === true) {
        for (const rt of affected) {
          if (!isTerminal(rt.machine.state)) {
            await queueJobEvent(rt, {
              type: "fail",
              code: "tab_missing",
              definitive: true,
              reason: "tab_discarded",
            });
          }
        }
      }
      broadcast();
    })
    .catch(recordError);
}

function noteConversationFromUrl(rt, url) {
  const conversationId = conversationIdFromUrl(url);
  if (conversationId === null) return;
  rt.machine.conversationId = rt.machine.conversationId ?? conversationId;
  rt.machine.conversationUrl = rt.machine.conversationUrl ?? url;
  rememberConversation(conversationId, url);
  if (Number.isInteger(rt.tabId)) {
    const entry = tabPool.get(rt.tabId);
    if (entry) {
      entry.conversationId = conversationId;
      entry.url = url;
      void persistPoolSession();
    }
  }
}

async function handleTabActivated(info) {
  await ensureReady();
  if (!info) return;
  const entry = tabPool.get(info.tabId) ?? null;
  if (!entry && info.tabId !== uiState.tabId) return;
  const tab = await readTab(info.tabId);
  if (tab !== null) updateTabState(tab);
  broadcast();
}

// ---------------------------------------------------------------------------
// Runtime messages and ports from UI pages
// ---------------------------------------------------------------------------

function handleRuntimeMessage(message, sender, sendResponse) {
  if (isObject(message) && message.type === "GA_EVENT") {
    handleContentEvent(message, sender).then(
      (result) => {
        try {
          sendResponse(result);
        } catch {
          // channel already closed
        }
      },
      (error) => {
        recordError(error);
        try {
          sendResponse({ ok: false, error: errorText(error) });
        } catch {
          // channel already closed
        }
      },
    );
    return true;
  }

  if (isObject(message) && message.target === "offscreen") {
    // Offscreen replies arrive through sendResponse; never treat them as a UI
    // command (the worker itself must not answer its own offscreen request).
    return false;
  }

  if (isObject(message) && MEDIA_MESSAGE_TYPES.has(message.type)) {
    handleMediaMessage(message, sender).then(
      (result) => {
        try {
          sendResponse(result);
        } catch {
          // channel already closed
        }
      },
      (error) => {
        recordError(error);
        try {
          sendResponse({ ok: false, error: errorText(error) });
        } catch {
          // channel already closed
        }
      },
    );
    return true;
  }

  if (!isTrustedUiSender(sender)) {
    try {
      sendResponse({ ok: false, error: "unauthorized_sender" });
    } catch {
      // channel already closed
    }
    return false;
  }

  ensureReady()
    .then(() => handleUiCommand(message, sender))
    .then(
      (result) => {
        try {
          sendResponse(result);
        } catch {
          // channel already closed
        }
      },
      (error) => {
        recordError(error);
        try {
          sendResponse({ ok: false, error: errorText(error) });
        } catch {
          // channel already closed
        }
      },
    );
  return true;
}

function isTrustedUiSender(sender) {
  if (runtime === null || !isObject(sender)) return false;
  if (sender.id !== runtime.id) return false;
  // Extension pages opened as tabs (for example the Options page) carry
  // sender.tab as well, so distinguish them from content scripts by URL.
  // Content scripts have the Gemini origin and stay rejected.
  const url = typeof sender.url === "string" ? sender.url : "";
  const base = typeof runtime.getURL === "function" ? runtime.getURL("") : "";
  if (url.length > 0 && base.length > 0) return url.startsWith(base);
  // Some browsers omit sender.url; without it only a privileged page (no tab)
  // is trusted.
  return sender.tab === undefined || sender.tab === null;
}

function handleConnect(port) {
  if (!isTrustedUiSender(port?.sender)) {
    try {
      port.disconnect();
    } catch {
      // already gone
    }
    return;
  }
  if (port.name !== SIDEPANEL_PORT) {
    // Accept other extension-page ports too, but only the side panel has a
    // documented contract today.
  }
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
  });
  port.onMessage.addListener((message) => {
    void handlePortMessage(port, message);
  });
  void ensureReady()
    .then(() => safePost(port, { type: "STATE_SNAPSHOT", state: snapshotState() }))
    .catch(recordError);
}

async function handlePortMessage(port, message) {
  if (!isObject(message)) return;
  try {
    const result = await handleUiCommand(message, port.sender);
    if (message.type === "GET_STATE" && result?.ok === true) {
      safePost(port, { type: "STATE_SNAPSHOT", state: result.state });
    }
    if (result?.ok === false) {
      safePost(port, {
        type: "ERROR",
        code: typeof result.error === "string" ? result.error : "command_failed",
        message: typeof result.error === "string" ? result.error : "command failed",
      });
    }
  } catch (error) {
    recordError(error);
    safePost(port, { type: "ERROR", code: "internal_error", message: errorText(error) });
  }
}

async function handleUiCommand(message, sender) {
  await ensureReady();
  const type = isObject(message) ? message.type : undefined;
  switch (type) {
    case "GET_STATE":
      return {
        ok: true,
        state: snapshotState(),
        settings: serializeSettings(),
        diagnostics: buildDiagnostics(),
      };
    case "SET_PAUSED":
      return setPaused(message.paused === true);
    case "STOP_ALL":
    case "KILL":
      return stopAll();
    case "CANCEL_JOB":
      return cancelJobById(message.jobId, "operator");
    case "CLEAR_QUEUE":
      return clearQueue();
    case "OPEN_GEMINI":
      return openGemini();
    case "OPEN_PANEL":
      return openPanel();
    case "OPEN_OPTIONS":
      return openOptions();
    case "SAVE_SETTINGS":
      return saveSettingsPatch(message.settings);
    case "DIAGNOSTICS":
      return { ok: true, diagnostics: buildDiagnostics() };
    case "PING":
      return { ok: true, pong: true, at: now() };
    default:
      return { ok: false, error: "unknown_command" };
  }
}

function buildDiagnostics() {
  return {
    bridgeConnected: bridge !== null && bridge.connected === true,
    bridgeId: uiState.bridgeId ?? undefined,
    extensionId: runtime?.id ?? undefined,
    version: EXTENSION_VERSION,
    tabId: Number.isInteger(uiState.tabId) ? uiState.tabId : undefined,
    tabReady: Number.isInteger(uiState.tabId) && isGeminiUrl(uiState.url),
    geminiStatus: uiState.geminiStatus,
    // Last GA_PING health, never assumed: the Task toggle only exists in a
    // normal new chat and capabilities change when Gemini rolls its UI.
    taskAvailable: uiState.taskAvailable === true,
    mediaCaptureActive: mediaCapture !== null && mediaCapture.outcome().pending,
    activeJobs: [...jobs.values()].filter((rt) => !isTerminal(rt.machine.state)).length,
    runningJobs: activeSlotEntries().length,
    maxConcurrentJobs: settings.maxConcurrentJobs,
    maxConcurrentLongJobs: settings.maxConcurrentLongJobs,
    poolTabs: tabPool.size,
    queuedJobs: queue.length,
    paused: settings.paused,
    lastError: lastErrorText ?? undefined,
  };
}

async function openGemini() {
  const sessionTab = await readSessionTab();
  try {
    const ensured = await ensureGeminiTab({
      api,
      tabId: sessionTab?.tabId ?? (Number.isInteger(uiState.tabId) ? uiState.tabId : undefined),
      groupId: sessionTab?.groupId ?? (Number.isInteger(uiState.groupId) ? uiState.groupId : undefined),
      createIfMissing: true,
    });
    if (ensured?.tab) {
      updateTabState(ensured.tab);
      await persistSessionTab({
        tabId: ensured.tab.id,
        groupId: ensured.groupId,
        windowId: ensured.windowId,
      });
    }
  } catch (error) {
    recordError(error);
    return { ok: false, error: errorText(error) };
  }
  broadcast();
  return { ok: true, state: snapshotState() };
}

async function openPanel() {
  const sidePanel = api?.sidePanel;
  if (!sidePanel || typeof sidePanel.open !== "function") {
    return { ok: false, error: "side_panel_unavailable" };
  }
  try {
    let windowId;
    if (api.windows && typeof api.windows.getLastFocused === "function") {
      const win = await callApi(api.windows, "getLastFocused");
      if (Number.isInteger(win?.id)) windowId = win.id;
    }
    await sidePanel.open(windowId === undefined ? {} : { windowId });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: "side_panel_open_failed" };
  }
}

async function openOptions() {
  if (runtime === null || typeof runtime.openOptionsPage !== "function") {
    return { ok: false, error: "options_unavailable" };
  }
  try {
    await runtime.openOptionsPage();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: "options_open_failed" };
  }
}

// ---------------------------------------------------------------------------
// Lifecycle handlers
// ---------------------------------------------------------------------------

async function handleInstalled(details) {
  let persisted = false;
  try {
    const stored = await store.getSettings({});
    if (!isObject(stored) || Object.keys(stored).length === 0) {
      await store.saveSettings(serializeSettings());
      persisted = true;
    }
  } catch (error) {
    recordError(error);
  }
  broadcast({ settingsChanged: persisted });
  void details;
}

async function handleStartup() {
  broadcast();
  if (!settings.paused) dispatchNext();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

void ensureReady().catch(() => {
  // initialize() already recorded the error; the next event retries setup.
});
