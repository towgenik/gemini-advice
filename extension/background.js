// gemini-advice background service worker (MV3).
//
// One replaceable relay/reducer around a durable job store:
//
//   native bridge (OpenCode)  <->  this worker  <->  Gemini content script
//                                   |
//                                   +-> popup / options / side panel
//
// It owns the single global queue (concurrency 1), the dedicated Gemini tab,
// per-job watchdogs, and the durable journal writes. Every listener is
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
// gemini.status (health|cancel) and gemini.result are bounded control calls.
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
//   worker -> tab  GA_PING   {}               -> {ok:true, health:{activeJobId?,
//                                                 activeState?, url, surface, ...}}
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
  DEFAULT_PREVIEW_BYTES,
  HARD_RESULT_BYTES,
  METHODS,
  STATES,
  TIMEOUTS,
  createResultEnvelope,
  isKnownErrorCode,
  isObject,
  makeErrorEnvelope,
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
  GEMINI_APP_URL,
  TabsError,
  ensureGeminiTab,
  getTabState,
  isGeminiUrl,
  navigateTab,
} from "./lib/tabs.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const EXTENSION_VERSION = "0.2.0";
const NATIVE_HOST_NAME = "com.gemini.advice";
const SIDEPANEL_PORT = "sidepanel";

const INSTANCE_KEY = "bg:instanceId";
const COUNTS_KEY = "bg:counts";
const CONVERSATIONS_KEY = "conversations";
const SESSION_TAB_KEY = "tab";

const SETTINGS_DEFAULTS = Object.freeze({
  paused: false,
  defaultWaitMs: 180000,
  settleMs: 1200,
  surface: "chat",
  captureMedia: false,
});

const SETTINGS_LIMITS = Object.freeze({
  defaultWaitMs: Object.freeze({ min: 15000, max: 1800000 }),
  settleMs: Object.freeze({ min: 300, max: 3000 }),
});

const SURFACE_VALUES = Object.freeze(["chat", "task", "auto"]);

const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60000;
const TAB_PING_TIMEOUT_MS = 4000;
const PRE_SUBMIT_TIMEOUT_MS = 120000;
const RESULT_WAIT_DEFAULT_MS = 30000;
const RESULT_WAIT_MAX_MS = 300000;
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
/** FIFO ids of jobs waiting for the single execution slot. */
const queue = [];
/** Internal id of the job holding the single slot, or null. */
let activeJobId = null;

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
/**
 * Serializes tab preparation across dispatches. An orphaned preparation (from
 * a job cancelled mid-flight) must finish before the next job can navigate the
 * same tab, otherwise the next prompt could land in the old conversation.
 */
let prepareChain = Promise.resolve();
/** True while storage reconciliation runs; dispatch waits for it. */
let reconciling = false;
/** Backoff counter for native-bridge reconnects. */
let bridgeReconnectAttempt = 0;
/** Last sanitized error text for diagnostics. */
let lastErrorText = null;
/** Incrementing suffix for internal reducer event ids. */
let internalEventCounter = 0;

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
  // Media capture is a later slice. Until a capture is active this listener is
  // a strict pass-through and never reroutes a user download.
  downloadsApi.onDeterminingFilename.addListener((item, suggest) => {
    const capture = mediaCaptureState;
    if (capture === null || capture.tabId !== undefined) {
      try {
        suggest();
      } catch {
        // The browser may already have finalized this download.
      }
      return;
    }
    try {
      suggest({ filename: capture.filename, conflictAction: capture.conflictAction });
    } catch {
      try {
        suggest();
      } catch {
        // best effort
      }
    }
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
    getInflight: () =>
      [...jobs.values()].filter((rt) => !isTerminal(rt.machine.state)).map((rt) => rt.requestId),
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
      if (rt !== null && !jobs.has(rt.id)) jobs.set(rt.id, rt);
    }

    const sessionTab = await readSessionTab();
    if (sessionTab !== null) {
      if (Number.isInteger(sessionTab.tabId)) uiState.tabId = sessionTab.tabId;
      if (Number.isInteger(sessionTab.groupId)) uiState.groupId = sessionTab.groupId;
    }
    await refreshOwnedTab();

    for (const rt of [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)) {
      if (isTerminal(rt.machine.state)) continue;
      const state = rt.machine.state;

      // A persisted run marker means GA_RUN may already have reached the tab.
      // It is never sent again: reattach only on positive evidence, else fail.
      if (rt.runState === RUN_STATES.SENDING || rt.runState === RUN_STATES.ACCEPTED || rt.contentAccepted === true) {
        const reattached = await tryReattachJob(rt);
        if (reattached) {
          if (activeJobId === null) activeJobId = rt.id;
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
      if (state === "parked" || state === "needs_user") {
        await armPersistedDeadline(rt);
        continue;
      }
      if (state === "ambiguous") {
        await armPersistedDeadline(rt);
        continue;
      }

      const reattached = await tryReattachJob(rt);
      if (reattached) {
        if (activeJobId === null) activeJobId = rt.id;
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
    noteTabHealth(health);
    rt.contentAccepted = true;
    rt.runState = RUN_STATES.ACCEPTED;
    // Conservative write-ahead: the content job is live, so a click may
    // already have happened even if the "submitted" event was lost.
    await ensureSubmitIntentRecorded(rt);
    return true;
  }
  return false;
}

async function armPersistedDeadline(rt) {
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
  return {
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
    surface: record.surface === "task" ? "task" : "chat",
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
    cancelledSent: false,
    eventCounter: 0,
    journalSeq: 0,
    opChain: Promise.resolve(),
    outboxId: null,
    armedKinds: new Set(),
    armedTimers: new Map(),
  };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function normalizeSettings(raw) {
  const source = isObject(raw) ? raw : {};
  const limits = SETTINGS_LIMITS;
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
  const merged = normalizeSettings({ ...settings, ...patch });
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
  if (wasPaused && !settings.paused) dispatchNext();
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

function activeJobSummary() {
  if (activeJobId === null) return null;
  const rt = jobs.get(activeJobId);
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
    gemini: { status: uiState.geminiStatus },
    queue: queue
      .map((id) => jobs.get(id))
      .filter((rt) => rt !== undefined)
      .map(jobSummary),
    activeJob: activeJobSummary(),
    paused: settings.paused,
    lastResult: uiState.lastResult,
    settings: serializeSettings(),
    capabilities: { taskAvailable: uiState.taskAvailable === true },
    counts: { queued: queue.length, active: activeJobId === null ? 0 : 1, done: counts.done },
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

function updateTabState(tab) {
  if (!isObject(tab)) return;
  if (Number.isInteger(tab.id)) uiState.tabId = tab.id;
  if (Number.isInteger(tab.groupId) && tab.groupId >= 0) uiState.groupId = tab.groupId;
  if (typeof tab.url === "string") {
    uiState.url = tab.url;
    updateGeminiStatusFromUrl(tab.url);
  }
}

function updateGeminiStatusFromUrl(url) {
  if (typeof url !== "string" || url.length === 0) {
    uiState.geminiStatus = "unknown";
    return;
  }
  if (/\/sorry\/|captcha/i.test(url)) {
    uiState.geminiStatus = "captcha_required";
    return;
  }
  if (/accounts\.google\.com|serviceLogin|\/signin/i.test(url)) {
    uiState.geminiStatus = "login_required";
    return;
  }
  uiState.geminiStatus = isGeminiUrl(url) ? "ready" : "unknown";
}

/** Fold a content-script GA_PING health payload into the UI capability flags. */
function noteTabHealth(health) {
  if (!isObject(health)) return;
  if (typeof health.taskAvailable === "boolean") uiState.taskAvailable = health.taskAvailable;
  if (typeof health.url === "string" && health.url.length > 0) {
    uiState.url = health.url;
    updateGeminiStatusFromUrl(health.url);
  }
}

// ---------------------------------------------------------------------------
// Durable job persistence
// ---------------------------------------------------------------------------

function jobRecord(rt) {
  return {
    id: rt.id,
    requestId: rt.requestId,
    requestKey: rt.requestKey ?? null,
    bridgeScope: rt.bridgeScope ?? null,
    method: rt.method,
    surface: rt.surface,
    mode: rt.mode,
    params: rt.params,
    rawFiles: persistableFiles(rt.rawFiles),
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
    machine: rt.machine,
  };
}

/**
 * Attachments are base64 and can be huge. Persist them only while the record
 * stays small enough for storage.local; otherwise the job survives a restart
 * without them (they are never re-sent anyway).
 */
function persistableFiles(files) {
  if (!Array.isArray(files) || files.length === 0) return [];
  try {
    const text = JSON.stringify(files);
    if (typeof text !== "string" || text.length > 512 * 1024) return [];
    return files;
  } catch {
    return [];
  }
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

async function persistSessionTab({ tabId, groupId, windowId }) {
  try {
    await store.setSessionState(SESSION_TAB_KEY, {
      tabId: Number.isInteger(tabId) ? tabId : null,
      groupId: Number.isInteger(groupId) ? groupId : null,
      windowId: Number.isInteger(windowId) ? windowId : null,
    });
  } catch {
    // storage.session may be unavailable (older engine); ids stay in memory.
  }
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
  if (rt.requestClosed) return;
  const state = mapProtocolState(rt.machine.state);
  if (state === rt.lastProgressState) return;
  const sent = safeBridgeSend(() =>
    bridge.sendProgress({
      id: rt.requestId,
      state,
      seq: rt.lastSeq,
      detail: { job_state: rt.machine.state, surface: rt.surface },
    }),
  );
  // Only remember the state once the bridge really saw it; a send attempted
  // before welcome must be retried on the next transition.
  if (sent) rt.lastProgressState = state;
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

  const wasActive = activeJobId === rt.id;
  await queueJobEvent(rt, { type: "deadline", expired: true, reason: kind });

  const stateAfter = rt.machine.state;
  if (isTerminal(stateAfter) || stateAfter === "ambiguous") {
    // A parked server-side task keeps running; every other expiry stops the
    // page turn so the tab is free for the next job.
    await sendTabCancel(rt, `deadline:${kind}`);
  }
  if (wasActive && rt.machine.state === "ambiguous") {
    // Keep the single slot until the ambiguous window reconciles.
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

async function prepareTab(rt) {
  const sessionTab = await readSessionTab();
  if (!stillActive(rt)) return null;
  let ensured;
  try {
    ensured = await ensureGeminiTab({
      api,
      tabId: sessionTab?.tabId ?? (Number.isInteger(uiState.tabId) ? uiState.tabId : undefined),
      groupId: sessionTab?.groupId ?? (Number.isInteger(uiState.groupId) ? uiState.groupId : undefined),
      createIfMissing: true,
    });
  } catch (error) {
    const code = error instanceof TabsError ? error.code : "tab_missing";
    throw new BackgroundError(code, errorText(error));
  }
  if (!ensured || !isObject(ensured.tab) || !Number.isInteger(ensured.tab.id)) {
    throw new BackgroundError("tab_missing", "could not open the Gemini tab");
  }
  // A cancel during tab creation must not let this orphaned dispatch navigate
  // the tab under the next job.
  if (!stillActive(rt)) return null;

  let tab = ensured.tab;
  uiState.tabId = tab.id;
  uiState.groupId = Number.isInteger(ensured.groupId) ? ensured.groupId : uiState.groupId;
  uiState.url = typeof tab.url === "string" ? tab.url : uiState.url;
  updateGeminiStatusFromUrl(uiState.url);
  await persistSessionTab({ tabId: tab.id, groupId: ensured.groupId, windowId: ensured.windowId });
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
  updateTabState(fresh);
  if (!isGeminiUrl(fresh.url)) {
    updateGeminiStatusFromUrl(fresh.url);
    const code = uiState.geminiStatus === "captcha_required" ? "captcha_required" : "login_required";
    throw new BackgroundError(code, `Gemini tab shows ${shortUrl(fresh.url) || "another page"}`);
  }
  uiState.geminiStatus = "ready";
  // Probe health once before the run: it reports whether the Task toggle and
  // composer actually exist on this page (capability flags are never assumed).
  const health = await tabSend(
    fresh.id,
    { type: "GA_PING" },
    { name: `ping:${rt.id}:prepare`, timeoutMs: TAB_PING_TIMEOUT_MS },
  );
  if (health?.ok === true) noteTabHealth(health.health);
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
// Dispatch: the single execution slot
// ---------------------------------------------------------------------------

function dispatchNext() {
  dispatchChain = dispatchChain
    .then(
      () => dispatchNextInner(),
      () => dispatchNextInner(),
    )
    .catch((error) => {
      recordError(error);
    });
  return dispatchChain;
}

function serializePrepare(fn) {
  const run = () => Promise.resolve().then(fn);
  const next = prepareChain.then(run, run);
  prepareChain = next.then(
    () => {},
    () => {},
  );
  return next;
}

async function dispatchNextInner() {
  await ensureReady();
  if (reconciling) return;
  if (settings.paused || activeJobId !== null || queue.length === 0) return;

  const jobId = queue.shift();
  const rt = jobs.get(jobId);
  if (!rt || rt.finalized || isTerminal(rt.machine.state) || ATTENTION_STATES.has(rt.machine.state)) {
    return dispatchNextInner();
  }

  activeJobId = rt.id;
  rt.startedAt = rt.startedAt ?? now();
  rt.runState = RUN_STATES.PREPARED;
  await persistJob(rt);
  broadcast();

  // Until SUBMIT_INTENT is persisted, a watchdog expiry is a definitive
  // timeout (the content script cannot have clicked send yet). Preparation
  // (editor, surface, attachments) gets a longer bounded window than the
  // post-click acceptance window.
  armJobDeadline(rt, "input", PRE_SUBMIT_TIMEOUT_MS);

  try {
    // Bound the tab work: a stuck browser API must not wedge the dispatch
    // chain forever. No GA_RUN has been sent, so a timeout is definitive.
    const tabOutcome = await withWatchdogDeadline(
      serializePrepare(() => prepareTab(rt)),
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
    // prepareTab returns null when the job was cancelled mid-preparation.
    if (!stillActive(rt) || !tab) return;
    rt.tabId = tab.id;

    // Write-ahead: the run marker and SUBMIT_INTENT are durable before GA_RUN
    // can reach the tab, so the click can never precede the persisted intent.
    // GA_RUN itself is never sent a second time.
    rt.runState = RUN_STATES.SENDING;
    rt.runSentAt = now();
    await persistJob(rt);
    await enqueueJobOp(rt, async () => {
      await runJobEvent(rt, {
        type: "submit_intent",
        tabId: tab.id,
        promptHash: rt.machine.promptHash ?? undefined,
      });
      await persistJob(rt);
    });
    if (!stillActive(rt)) return;

    await sendRun(rt);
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
}

function stillActive(rt) {
  return (
    activeJobId === rt.id &&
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
  if (answer.length > 0 || citations.length > 0 || media.length > 0) {
    const answerChars = Number.isInteger(result.answer_chars) ? result.answer_chars : answer.length;
    if (answer.length > 0) await persistFullAnswer(rt, answer);
    // The machine keeps a bounded copy; the full text is in the payload and
    // paged by gemini.result. The preview cap is applied per result envelope.
    const capped = truncateUtf8(answer, HARD_RESULT_BYTES).text;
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
  }
  await settleIfNeeded(rt);
  return { ok: true };
}

/**
 * Persist the full extracted answer outside the job record. The job record
 * keeps only the capped copy so a long answer cannot bloat storage.local.
 */
async function persistFullAnswer(rt, answer) {
  if (store === null || typeof answer !== "string" || answer.length === 0) return;
  try {
    const full = sanitizeMarkdown(answer, Number.MAX_SAFE_INTEGER).markdown;
    await store.putPayload(rt.id, "answer", { text: full, chars: full.length });
  } catch (error) {
    recordError(error);
    if (!rt.machine.flags.includes("full_answer_unavailable")) {
      rt.machine.flags.push("full_answer_unavailable");
    }
  }
}

/**
 * A requires_action result carries typed approval metadata from the content
 * driver. Map it onto the reducer's own approval events so the job is parked
 * correctly (never silently left to expire as a timeout).
 */
async function applyRequiresAction(rt, result) {
  const approval = isObject(result.approval) ? result.approval : {};
  const kind = typeof approval.kind === "string" ? approval.kind : "generic";
  // Typed, page-text-free metadata attached to the bridge result.
  rt.contentApproval = {
    kind,
    action: typeof approval.action === "string" ? approval.action.slice(0, 64) : "review",
    start_enabled: approval.start_enabled === true,
    auto_start: approval.auto_start === true,
  };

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

async function deliverAttention(rt) {
  if (!rt.requestClosed) {
    const entry = buildOutboxEntry(rt);
    if (entry !== null) {
      rt.requestClosed = true;
      // Durable before delivery: a restart must not build a second terminal
      // frame for a request the bridge already closed.
      await persistJob(rt);
      await enqueueOutboxEntry(entry);
      await deliverOutboxEntry(entry.id);
    }
  }
  resolveResultWaiters(rt);

  if (rt.machine.state !== "ambiguous") {
    if (activeJobId === rt.id) activeJobId = null;
    const index = queue.indexOf(rt.id);
    if (index >= 0) queue.splice(index, 1);
    broadcast();
    dispatchNext();
  } else {
    broadcast();
  }
}

async function finalizeTerminal(rt) {
  if (rt.finalized) return;
  rt.finalized = true;
  cancelJobDeadlines(rt);

  try {
    if (!rt.requestClosed) {
      const entry = buildOutboxEntry(rt);
      rt.requestClosed = true;
      if (entry !== null) {
        await enqueueOutboxEntry(entry);
        rt.outboxId = entry.id;
      }
    } else {
      const late = buildOutboxEntry(rt);
      if (late !== null) {
        late.deliver = false;
        await enqueueOutboxEntry(late);
      }
    }
  } catch (error) {
    recordError(error);
  }

  await persistJob(rt);
  updateLastResult(rt);
  counts.done += 1;
  void persistCounts();
  if (activeJobId === rt.id) activeJobId = null;
  const index = queue.indexOf(rt.id);
  if (index >= 0) queue.splice(index, 1);
  resolveResultWaiters(rt);
  broadcast();
  if (rt.outboxId !== null) await deliverOutboxEntry(rt.outboxId);
  dispatchNext();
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
    if (activeJobId === rt.id) continue;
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
    max_bytes: Number.isInteger(over.maxBytes)
      ? over.maxBytes
      : Number.isInteger(rt.params.max_chars)
        ? rt.params.max_chars
        : DEFAULT_PREVIEW_BYTES,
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
    if (isObject(rt.contentApproval)) envelope.approval = { ...rt.contentApproval };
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

async function deliverOutboxEntry(id) {
  if (store === null) return false;
  let entry;
  try {
    entry = await store.getOutbox(id);
  } catch (error) {
    recordError(error);
    return false;
  }
  if (!entry || entry.deliveredAt) return false;
  if (entry.deliver === false) return false;
  // An entry from a previous native-host process must never answer a reused
  // wire id in the current one.
  if (!entryMatchesScope(entry)) return false;
  if (bridge === null || !bridge.connected || !bridge.welcomed) return false;
  try {
    if (entry.kind === "error") {
      bridge.sendError({
        id: entry.requestId,
        code: mapErrorCode(entry.error?.code),
        message: typeof entry.error?.message === "string" ? entry.error.message : "request failed",
        detail: isObject(entry.error?.detail) ? entry.error.detail : undefined,
      });
    } else {
      bridge.sendResult({ id: entry.requestId, result: entry.result });
    }
    await store.markDelivered(id, { deliveredAt: now() });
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
  const budgets = budgetsFor(frame, surface);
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
  // inlineText is a caller option the protocol normalizer does not carry; it
  // is merged here so the content driver can inline text attachments.
  const normalizedParams = { ...normalized, inlineText: params.inlineText === true };

  const rt = {
    id,
    requestId: frame.id,
    requestKey,
    bridgeScope: bridgeScopeValue,
    method: canonicalJobMethod(method),
    surface,
    mode,
    params: normalizedParams,
    rawFiles: normalizeFiles(params.files),
    promptHash,
    promptPreview: previewText(prompt, 160),
    machine,
    createdAt,
    startedAt: null,
    tabId: null,
    deadlineAt:
      createdAt +
      Math.min(
        Number.isFinite(frame.deadlineMs) ? frame.deadlineMs : DEFAULT_BUDGETS.ceilingHard,
        surface === "task" ? DEFAULT_BUDGETS.taskCeiling : budgets.chatCeiling,
      ),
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
  }

  dispatchNext();
}

function resolveSurface(requested) {
  if (requested === "task") return "task";
  if (requested === "auto") return settings.surface === "task" ? "task" : "chat";
  if (requested === "chat") return "chat";
  return settings.surface === "task" ? "task" : "chat";
}

function normalizeFiles(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (out.length >= 10) break;
    // A bare string is a path: MV3 cannot read it, so it is not forwarded.
    if (typeof item === "string") continue;
    if (!isObject(item)) continue;
    if (typeof item.name !== "string" || item.name.length === 0) continue;
    if (typeof item.dataBase64 !== "string") continue;
    out.push({
      name: truncateUtf8(item.name, 255).text,
      mime:
        typeof item.mime === "string" && item.mime.length > 0
          ? truncateUtf8(item.mime, 128).text
          : "application/octet-stream",
      dataBase64: item.dataBase64,
    });
  }
  return out;
}

function budgetsFor(frame, surface) {
  const waitMs =
    typeof frame?.params?.wait_s === "number" ? frame.params.wait_s * 1000 : settings.defaultWaitMs;
  const requested = clampInteger(waitMs, 15000, DEFAULT_BUDGETS.ceilingHard, settings.defaultWaitMs);
  const deadlineBound = Number.isFinite(frame?.deadlineMs)
    ? clampInteger(frame.deadlineMs, 1000, DEFAULT_BUDGETS.ceilingHard, requested)
    : DEFAULT_BUDGETS.ceilingHard;
  const bound = Math.max(5000, Math.min(requested, deadlineBound, DEFAULT_BUDGETS.ceilingHard));
  return {
    chatCeiling: bound,
    ceilingHard: Math.max(bound, 15000),
    taskCeiling: Math.min(DEFAULT_BUDGETS.taskCeiling, Math.max(bound, 60000)),
    // SUBMIT_INTENT is persisted before GA_RUN, so the acceptance deadline
    // starts during page preparation. Give preparation the same bounded
    // window as the pre-submit watchdog; the content driver enforces its own
    // 15 s acceptance budget and reports the real outcome.
    sendAcceptance: PRE_SUBMIT_TIMEOUT_MS,
  };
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
    const summary = [
      `bridge: ${bridge !== null && bridge.connected ? "connected" : "disconnected"}`,
      `queue: ${queue.length}`,
      `active: ${activeJobId ?? "none"}`,
      `paused: ${settings.paused}`,
      `tab: ${uiState.tabId ?? "none"}`,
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
  const target = requestedId !== null
    ? await findJobByAnyId(requestedId)
    : activeJobId
      ? jobs.get(activeJobId) ?? null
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

  const ready = isTerminal(rt.machine.state) || ATTENTION_STATES.has(rt.machine.state);
  if (ready) {
    const result = await pagedResultEnvelope(rt, offset, maxBytes);
    safeBridgeSend(() => bridge.sendResult({ id: frame.id, result }));
    return;
  }

  const waitMs = clampInteger(
    typeof frame?.params?.wait_s === "number"
      ? frame.params.wait_s * 1000
      : RESULT_WAIT_DEFAULT_MS,
    0,
    Math.min(RESULT_WAIT_MAX_MS, DEFAULT_BUDGETS.ceilingHard),
    RESULT_WAIT_DEFAULT_MS,
  );
  if (waitMs === 0) {
    const result = await pagedResultEnvelope(rt, offset, maxBytes);
    safeBridgeSend(() => bridge.sendResult({ id: frame.id, result }));
    return;
  }

  const waiter = {
    // The terminal envelope is only a wake-up: paging always reads the full
    // durable answer, never the already-truncated preview.
    respond: () => {
      void pagedResultEnvelope(rt, offset, maxBytes)
        .then((result) => respondBridgeResult(frame.id, result))
        .catch(recordError);
    },
    cancel: null,
  };
  waiter.cancel = scheduleBounded(`result:${frame.id}`, waitMs, () => {
    const set = resultWaiters.get(rt.id);
    if (set) {
      set.delete(waiter);
      if (set.size === 0) resultWaiters.delete(rt.id);
    }
    void pagedResultEnvelope(rt, offset, maxBytes)
      .then((envelope) => {
        envelope.flags = [...new Set([...(envelope.flags ?? []), "wait_timeout"])];
        return respondBridgeResult(frame.id, envelope);
      })
      .catch(recordError);
  });
  if (waiter.cancel === null) {
    const result = await pagedResultEnvelope(rt, offset, maxBytes);
    safeBridgeSend(() => bridge.sendResult({ id: frame.id, result }));
    return;
  }
  let set = resultWaiters.get(rt.id);
  if (!set) {
    set = new Set();
    resultWaiters.set(rt.id, set);
  }
  set.add(waiter);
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

async function handleBridgeCancel(frame) {
  await ensureReady();
  const rt = await findJobByRequestIdAsync(frame?.id);
  if (rt === null) {
    // Unknown request: still close the host's pending id instead of leaving
    // the cancel unanswered.
    safeBridgeSend(() => bridge.sendAck({ id: frame?.id, terminal: true }));
    return;
  }
  if (isTerminal(rt.machine.state)) {
    safeBridgeSend(() => bridge.sendAck({ id: frame.id, terminal: true }));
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
  const rt = frame?.id !== undefined ? await findJobByRequestIdAsync(frame.id) : null;
  if (rt !== null && !isTerminal(rt.machine.state)) {
    await queueJobEvent(rt, {
      type: "fail",
      code,
      definitive: false,
      reason: "bridge_error",
    });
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
// Cancellation and kill switch
// ---------------------------------------------------------------------------

async function cancelJobInternal(jobId, reason, { silentBridge = false, dispatch = true } = {}) {
  const rt = jobs.get(jobId);
  if (!rt) return { ok: false, error: "unknown_job" };
  if (isTerminal(rt.machine.state)) return { ok: true, already: true, state: rt.machine.state };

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
  if (activeJobId !== null) ids.add(activeJobId);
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
  if (wasUiTab) {
    uiState.tabId = null;
    uiState.groupId = null;
    uiState.url = null;
    uiState.geminiStatus = "unknown";
  }
  if (affected.length === 0 && !wasUiTab) return;

  void ensureReady()
    .then(async () => {
      if (wasUiTab) await store.deleteSessionState(SESSION_TAB_KEY).catch(() => {});
      for (const rt of affected) {
        rt.tabId = null;
        await queueJobEvent(rt, {
          type: "fail",
          code: "tab_missing",
          definitive: true,
          reason: "tab_closed",
        });
      }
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

  if (tabId !== uiState.tabId) return;
  if (isObject(tab)) {
    updateTabState({ ...tab, id: tabId });
  }
  if (typeof changeInfo?.url === "string") updateGeminiStatusFromUrl(changeInfo.url);

  void ensureReady()
    .then(async () => {
      if (typeof changeInfo?.url === "string" && activeJobId !== null) {
        const rt = jobs.get(activeJobId);
        if (rt) {
          await enqueueJobOp(rt, async () => {
            noteConversationFromUrl(rt, changeInfo.url);
            await persistJob(rt);
          }).catch(recordError);
        }
      }
      if (tab?.discarded === true && activeJobId !== null) {
        const rt = jobs.get(activeJobId);
        if (rt && !isTerminal(rt.machine.state)) {
          await queueJobEvent(rt, {
            type: "fail",
            code: "tab_missing",
            definitive: true,
            reason: "tab_discarded",
          });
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
}

async function handleTabActivated(info) {
  await ensureReady();
  if (!info || info.tabId !== uiState.tabId) return;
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
  // Content scripts carry sender.tab; only extension pages may issue commands.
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
    activeJobs: [...jobs.values()].filter((rt) => !isTerminal(rt.machine.state)).length,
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

// Media capture is a later slice; the downloads hook above stays a pass-through
// until a capture session exists. This variable is the only state it consults.
const mediaCaptureState = null;

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

void ensureReady().catch(() => {
  // initialize() already recorded the error; the next event retries setup.
});
