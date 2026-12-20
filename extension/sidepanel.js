/**
 * gemini-advice side panel: live operator console.
 *
 * Push-driven UI. It opens one long-lived runtime port to the background
 * service worker, asks for a single state snapshot, and re-renders whenever a
 * state message arrives. Both the canonical `STATE_SNAPSHOT` / `STATE_PATCH`
 * pair and the compatibility aliases `STATE` / `STATE_UPDATE` are accepted,
 * plus `SETTINGS_CHANGED`; the state is the canonical background shape
 * ({bridge, tab, tabs: [tabSummary], gemini, queue: [jobSummary],
 * activeJobs: [jobSummary], activeJob (legacy alias for the oldest active
 * job), paused, lastResult, settings, capabilities, counts}). There is no
 * recurring timer or polling loop; the only timer is a one-shot
 * exponential-backoff reconnect after the port disconnects.
 *
 * UI -> background messages (over the port):
 *   {type: "GET_STATE"}
 *   {type: "SET_PAUSED", paused: boolean}
 *   {type: "STOP_ALL"}
 *   {type: "CANCEL_JOB", jobId: string}
 *   {type: "CLEAR_QUEUE"}
 *   {type: "OPEN_GEMINI"}
 *
 * Background -> UI messages:
 *   {type: "STATE_SNAPSHOT", state: object}
 *   {type: "STATE_PATCH", state: object}
 *   {type: "NOTICE" | "ERROR", message?: string, code?: string}
 *
 * The page is CSP-safe: no dynamic code evaluation, no markup sinks and no
 * inline handlers. Every state value reaches the DOM through textContent
 * after a local shape guard, and only preview fields are read for prompts and
 * results (never full prompt or answer bodies).
 */

const api = globalThis.browser ?? globalThis.chrome;

const PORT_NAME = "sidepanel";
const GEMINI_URL = "https://gemini.google.com/app";
const MAX_PROMPT_PREVIEW = 180;
const MAX_RESULT_PREVIEW = 1200;
const MAX_QUEUE_RENDER = 100;
const MAX_QUEUE_ACCEPT = 200;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * True only for messages from this extension's privileged contexts (the
 * service worker or another extension page). Content scripts share the
 * extension id but always carry `sender.tab`, so they are rejected; when the
 * browser reports `sender.url`, it must be an origin this extension owns.
 */
function isTrustedUiSender(sender) {
  if (!sender || !api?.runtime || sender.id !== api.runtime.id) return false;
  if (sender.tab !== undefined && sender.tab !== null) return false;
  const url = sender.url;
  if (typeof url === "string" && url.length > 0) {
    const base = typeof api.runtime.getURL === "function" ? api.runtime.getURL("") : "";
    if (base && !url.startsWith(base)) return false;
  }
  return true;
}

/**
 * A port only exposes `sender` on the side that receives the connection, so
 * this rejects a reported foreign sender and otherwise trusts a port this page
 * opened itself.
 */
function isTrustedPortSender(candidate) {
  const sender = candidate?.sender;
  if (!sender) return true;
  return isTrustedUiSender(sender);
}

function toFinite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Coerce a bounded display string: strips control, bidi and zero-width
 * characters, trims, and truncates by code point. Returns "" for non-strings.
 */
function cleanText(value, maxLength) {
  if (typeof value !== "string" || value.length === 0) return "";
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code === 0x09 || code === 0x0a) {
      out += char;
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    if (
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      code === 0x200b ||
      code === 0x200c ||
      code === 0x200d ||
      code === 0x2060 ||
      code === 0xfeff
    ) {
      continue;
    }
    out += char;
  }
  out = out.trim();
  if (maxLength === undefined) return out;
  const points = [...out];
  if (points.length <= maxLength) return out;
  return `${points.slice(0, Math.max(0, maxLength - 1)).join("")}…`;
}

/** Numeric timestamps are epoch milliseconds; ISO date strings are parsed. */
function toMillis(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value === "string" && value.length > 0 && value.length <= 40) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function formatClock(millis) {
  const date = new Date(millis);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDuration(millis) {
  const totalSeconds = Math.max(0, Math.round(millis / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** Static relative label computed at render time (updates arrive by push). */
function relativeTime(millis) {
  const delta = Date.now() - millis;
  if (!Number.isFinite(delta)) return "at an unknown time";
  if (Math.abs(delta) < 5000) return "just now";
  const label = formatDuration(Math.abs(delta));
  return delta > 0 ? `${label} ago` : `in ${label}`;
}

function element(tag, className, textContent) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (textContent !== undefined && textContent !== null) node.textContent = String(textContent);
  return node;
}

function byId(id) {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`sidepanel: missing #${id}`);
  return node;
}

// ---------------------------------------------------------------------------
// DOM references
// ---------------------------------------------------------------------------

const ui = {
  connectionBadge: byId("connection-badge"),
  instanceLabel: byId("instance-label"),
  bridgeDot: byId("bridge-leg-dot"),
  bridgeDetail: byId("bridge-leg-detail"),
  tabDot: byId("tab-leg-dot"),
  tabDetail: byId("tab-leg-detail"),
  loginDot: byId("login-leg-dot"),
  loginDetail: byId("login-leg-detail"),
  pauseButton: byId("pause-button"),
  stopButton: byId("stop-button"),
  openGemini: byId("open-gemini"),
  openOptions: byId("open-options"),
  taskCapability: byId("task-capability"),
  activeJob: byId("active-job"),
  queueCount: byId("queue-count"),
  clearQueue: byId("clear-queue"),
  queueList: byId("queue-list"),
  queueEmpty: byId("queue-empty"),
  lastResult: byId("last-result"),
  counts: byId("counts"),
  liveStatus: byId("live-status"),
};

// ---------------------------------------------------------------------------
// State normalization (shape guard)
// ---------------------------------------------------------------------------

function normalizeJob(raw) {
  if (!isObject(raw)) return null;
  return {
    id: cleanText(raw.id, 64),
    state: cleanText(raw.state, 32) || "unknown",
    surface: raw.surface === "task" ? "task" : "chat",
    lane: raw.lane === "long" ? "long" : raw.lane === "short" ? "short" : null,
    tabId: toFinite(raw.tabId),
    promptPreview: cleanText(raw.promptPreview, MAX_PROMPT_PREVIEW),
    createdAt: toMillis(raw.createdAt),
    startedAt: toMillis(raw.startedAt),
  };
}

function normalizeTabs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 8)) {
    if (!isObject(item)) continue;
    const tabId = toFinite(item.tabId ?? item.id);
    if (tabId === null) continue;
    out.push({
      tabId: Math.trunc(tabId),
      windowId: toFinite(item.windowId),
      groupId: normalizeGroupId(item.groupId),
      url: cleanText(item.url, 300),
      state: cleanText(item.state, 24) || "unknown",
      conversationId: cleanText(item.conversationId, 120),
      leaseJobId: cleanText(item.leaseJobId, 64),
    });
  }
  return out;
}

function normalizeResult(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    return {
      state: "",
      surface: "chat",
      preview: cleanText(raw, MAX_RESULT_PREVIEW),
      jobId: "",
      elapsedMs: null,
      at: null,
    };
  }
  if (!isObject(raw)) return null;
  const previewSource = [raw.preview, raw.answerPreview, raw.excerpt, raw.summary, raw.answer].find(
    (value) => typeof value === "string" && value.length > 0,
  );
  const timing = isObject(raw.timing) ? raw.timing : {};
  return {
    state: cleanText(raw.state, 32),
    surface: raw.surface === "task" ? "task" : "chat",
    preview: cleanText(previewSource ?? "", MAX_RESULT_PREVIEW),
    jobId: cleanText(raw.job_id ?? raw.jobId, 64),
    elapsedMs: toFinite(timing.elapsed_ms ?? raw.elapsedMs),
    at: toMillis(raw.at ?? raw.finishedAt ?? raw.createdAt),
  };
}

function countValue(value, fallback) {
  const number = toFinite(value);
  if (number === null) return fallback;
  return Math.max(0, Math.trunc(number));
}

function normalizeCounts(source, queueLength, activeCount) {
  const counts = isObject(source.counts) ? source.counts : {};
  const queueSource = isObject(source.queueCounts) ? source.queueCounts : {};

  let auditCount = countValue(counts.audit, 0);
  if (typeof source.audit === "number") {
    auditCount = countValue(source.audit, auditCount);
  } else if (Array.isArray(source.audit)) {
    auditCount = source.audit.length;
  } else if (isObject(source.audit)) {
    auditCount = countValue(source.audit.count ?? source.audit.events ?? source.audit.entries, auditCount);
  }

  return {
    queued: countValue(counts.queued ?? queueSource.pending ?? queueSource.queued, queueLength),
    active: countValue(counts.active ?? queueSource.active, activeCount),
    completed: countValue(counts.done ?? counts.completed ?? queueSource.completed, 0),
    failed: countValue(counts.failed ?? queueSource.failed, 0),
    audit: auditCount,
  };
}

function normalizeGroupId(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return String(Math.trunc(value));
  if (typeof value === "string" && value.length > 0) return cleanText(value, 32) || null;
  return null;
}

function normalizeState(raw) {
  const source = isObject(raw) ? raw : {};
  const bridge = isObject(source.bridge) ? source.bridge : {};
  const tab = isObject(source.tab) ? source.tab : {};
  const gemini = isObject(source.gemini) ? source.gemini : {};
  const settings = isObject(source.settings) ? source.settings : {};
  const capabilities = isObject(source.capabilities) ? source.capabilities : {};

  const queueSource = Array.isArray(source.queue)
    ? source.queue
    : isObject(source.queue) && Array.isArray(source.queue.pending)
      ? source.queue.pending
      : [];
  const queue = queueSource
    .map(normalizeJob)
    .filter((job) => job !== null && job.id !== "")
    .slice(0, MAX_QUEUE_ACCEPT);

  const activeJobs = Array.isArray(source.activeJobs)
    ? source.activeJobs
        .map(normalizeJob)
        .filter((job) => job !== null && job.id !== "")
        .slice(0, 20)
    : [];
  const legacyActiveJob = normalizeJob(source.activeJob);
  if (activeJobs.length === 0 && legacyActiveJob && legacyActiveJob.id !== "") {
    activeJobs.push(legacyActiveJob);
  }
  const activeJob = (legacyActiveJob && legacyActiveJob.id !== "" ? legacyActiveJob : activeJobs[0]) ?? null;
  const tabs = normalizeTabs(source.tabs);
  const lastResult = normalizeResult(source.lastResult);
  const paused =
    typeof source.paused === "boolean"
      ? source.paused
      : typeof settings.paused === "boolean"
        ? settings.paused
        : tab.paused === true;

  return {
    bridge: {
      connected: bridge.connected === true,
      instanceId: cleanText(bridge.instanceId, 64),
    },
    tab: {
      ready: tab.ready === true,
      url: cleanText(tab.url, 300),
      groupId: normalizeGroupId(tab.groupId),
      paused: tab.paused === true,
    },
    tabs,
    gemini: {
      status: cleanText(gemini.status, 40) || "unknown",
    },
    queue,
    activeJob,
    activeJobs,
    lastResult,
    settings: { paused },
    counts: normalizeCounts(source, queue.length, activeJobs.length),
    capabilities: {
      taskAvailable: capabilities.taskAvailable === true,
    },
  };
}

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Merge a STATE_PATCH into the current state. Plain objects merge recursively,
 * arrays and scalars replace, and `null` is an explicit replacement (so
 * `activeJob: null` clears it). Prototype-mutating keys are ignored.
 */
function mergePatch(base, patch) {
  if (!isObject(patch)) return base;
  const output = Array.isArray(base) ? base.slice() : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_PATCH_KEYS.has(key)) continue;
    const current = output[key];
    // A result record is atomic: replacing it avoids stale previews from an
    // earlier job when the patch only carries some of the new fields.
    if (key === "lastResult") {
      output[key] = value;
      continue;
    }
    // A new active job id must not inherit startedAt/progress from the old one.
    if (
      key === "activeJob" &&
      isObject(value) &&
      isObject(current) &&
      typeof value.id === "string" &&
      value.id !== current.id
    ) {
      output[key] = value;
      continue;
    }
    if (key === "activeJob" && !Array.isArray(patch.activeJobs)) {
      output.activeJobs = isObject(value) ? [value] : [];
    }
    output[key] = isObject(value) && isObject(current) ? mergePatch(current, value) : value;
  }
  return output;
}

// ---------------------------------------------------------------------------
// Runtime connection
// ---------------------------------------------------------------------------

let state = normalizeState(null);
let port = null;
let reconnectTimer = 0;
let reconnectDelay = RECONNECT_MIN_MS;
let lastAnnouncement = "";

function clearReconnectTimer() {
  if (reconnectTimer !== 0) {
    clearTimeout(reconnectTimer);
    reconnectTimer = 0;
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== 0) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = 0;
    connect();
  }, delay);
}

function dropPort() {
  port = null;
  scheduleReconnect();
  render();
}

function post(message) {
  if (port === null) return false;
  try {
    port.postMessage(message);
    return true;
  } catch {
    dropPort();
    return false;
  }
}

function applySettings(settings) {
  if (!isObject(settings)) return;
  state = normalizeState({
    ...state,
    settings: { ...state.settings, ...settings },
    paused: typeof settings.paused === "boolean" ? settings.paused : state.paused,
  });
}

function handleMessage(message) {
  if (!isObject(message)) return;
  reconnectDelay = RECONNECT_MIN_MS;

  if (message.type === "STATE_SNAPSHOT") {
    if (isObject(message.state)) state = normalizeState(message.state);
    if (isObject(message.settings)) applySettings(message.settings);
    render();
    return;
  }

  // STATE / STATE_UPDATE are compatibility aliases: merge so a partial payload
  // keeps the rest of the state.
  if (message.type === "STATE_PATCH" || message.type === "STATE_UPDATE" || message.type === "STATE") {
    if (isObject(message.state)) state = normalizeState(mergePatch(state, message.state));
    if (isObject(message.settings)) applySettings(message.settings);
    render();
    return;
  }

  if (message.type === "SETTINGS_CHANGED") {
    applySettings(message.settings);
    render();
    return;
  }

  if (message.type === "NOTICE" || message.type === "ERROR") {
    const note = cleanText(
      typeof message.message === "string" ? message.message : message.code,
      200,
    );
    if (note) announce(note);
  }
}

function handleDisconnect() {
  dropPort();
}

function connect() {
  clearReconnectTimer();

  if (!api || !api.runtime || typeof api.runtime.connect !== "function") {
    render();
    return;
  }

  let nextPort;
  try {
    nextPort = api.runtime.connect({ name: PORT_NAME });
  } catch {
    scheduleReconnect();
    render();
    return;
  }

  port = nextPort;
  if (!isTrustedPortSender(nextPort)) {
    try {
      nextPort.disconnect();
    } catch {
      // already gone
    }
    port = null;
    scheduleReconnect();
    render();
    return;
  }
  nextPort.onMessage.addListener(handleMessage);
  nextPort.onDisconnect.addListener(handleDisconnect);
  post({ type: "GET_STATE" });
  render();
}

// ---------------------------------------------------------------------------
// Connection rendering
// ---------------------------------------------------------------------------

function setTone(node, tone) {
  node.dataset.tone = tone;
}

function shortUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    const path = url.pathname === "/" ? "" : url.pathname;
    return cleanText(`${url.hostname}${path}`, 80);
  } catch {
    return "";
  }
}

function humanizeStatus(status) {
  return (cleanText(status, 40) || "unknown").replace(/[_-]+/g, " ");
}

function loginToneFor(status) {
  const value = humanizeStatus(status).toLowerCase();
  if (
    /(required|signed out|logged out|not signed|not logged|expired|error|fail|blocked|captcha|denied|unauth)/.test(
      value,
    )
  ) {
    return "bad";
  }
  if (/(signed in|logged in|ready|ok|active|connected|available)/.test(value)) return "ok";
  return "warn";
}

function renderConnection() {
  const portOpen = port !== null;

  let bridgeTone = "bad";
  let bridgeText = "console disconnected from background";
  if (portOpen && state.bridge.connected) {
    bridgeTone = "ok";
    bridgeText = state.bridge.instanceId ? `connected · ${state.bridge.instanceId}` : "connected";
  } else if (portOpen) {
    bridgeTone = "warn";
    bridgeText = "background reachable · native bridge offline";
  }
  setTone(ui.bridgeDot, bridgeTone);
  ui.bridgeDetail.textContent = bridgeText;

  const tabParts = [state.tab.ready ? "ready" : "not ready"];
  const urlLabel = shortUrl(state.tab.url);
  if (urlLabel) tabParts.push(urlLabel);
  if (state.tabs.length > 0) {
    tabParts.push(`${state.tabs.length} ${state.tabs.length === 1 ? "tab" : "tabs"} in pool`);
  }
  tabParts.push(state.tab.groupId === null ? "not grouped" : `group ${state.tab.groupId}`);
  if (state.settings.paused) tabParts.push("paused");
  setTone(ui.tabDot, state.tab.ready ? "ok" : state.bridge.connected ? "warn" : "idle");
  ui.tabDetail.textContent = tabParts.join(" · ");

  const loginTone = loginToneFor(state.gemini.status);
  setTone(ui.loginDot, loginTone);
  ui.loginDetail.textContent =
    loginTone === "bad" ? `${humanizeStatus(state.gemini.status)} · needs attention` : humanizeStatus(state.gemini.status);

  let badgeTone = "bad";
  let badgeText = "console offline";
  if (portOpen && state.bridge.connected) {
    badgeTone = "ok";
    badgeText = "bridge live";
  } else if (portOpen) {
    badgeTone = "warn";
    badgeText = "bridge offline";
  }
  setTone(ui.connectionBadge, badgeTone);
  ui.connectionBadge.textContent = badgeText;
  ui.instanceLabel.textContent = state.bridge.instanceId
    ? `instance ${state.bridge.instanceId}`
    : "operator console";
}

// ---------------------------------------------------------------------------
// Job rendering
// ---------------------------------------------------------------------------

const JOB_STAGES = Object.freeze([
  { label: "Queued", states: ["queued"] },
  { label: "Tab", states: ["tab_ready"] },
  { label: "Submit", states: ["submitting", "submitted", "accepted", "ambiguous"] },
  { label: "Generate", states: ["thinking", "streaming"] },
  { label: "Extract", states: ["extracting", "settling"] },
  {
    label: "Done",
    states: ["complete", "partial", "requires_action", "failed", "cancelled", "timed_out", "parked"],
  },
]);

function jobStateTone(jobState) {
  const value = typeof jobState === "string" ? jobState.toLowerCase() : "";
  if (value === "complete") return "ok";
  if (value === "partial" || value === "requires_action" || value === "parked") return "warn";
  if (value === "failed" || value === "timed_out" || value === "ambiguous") return "bad";
  if (value === "cancelled" || value === "queued") return "idle";
  return "busy";
}

function stageIndexFor(jobState) {
  const value = typeof jobState === "string" ? jobState.toLowerCase() : "";
  for (let index = 0; index < JOB_STAGES.length; index += 1) {
    if (JOB_STAGES[index].states.includes(value)) return index;
  }
  return 0;
}

function buildStageRail(jobState) {
  const current = stageIndexFor(jobState);
  const tone = jobStateTone(jobState);
  const list = element("ol", "stage-rail");
  list.setAttribute("aria-label", "Job progress");

  JOB_STAGES.forEach((stage, index) => {
    const item = element("li", "stage", stage.label);
    if (index < current) item.classList.add("is-done");
    if (index === current) {
      item.setAttribute("aria-current", "step");
      if (tone === "ok" || tone === "warn" || tone === "bad") item.dataset.tone = tone;
    }
    list.append(item);
  });

  return list;
}

function describeJobTiming(job) {
  const parts = [humanizeStatus(job.state)];
  if (job.startedAt !== null) {
    parts.push(`started ${relativeTime(job.startedAt)} (${formatClock(job.startedAt)})`);
  } else if (job.createdAt !== null) {
    parts.push(`queued ${relativeTime(job.createdAt)} (${formatClock(job.createdAt)})`);
  }
  return parts.join(" · ");
}

function makeBadge(label, tone) {
  const badge = element("span", "badge", cleanText(label, 40) || "unknown");
  badge.dataset.tone = tone;
  return badge;
}

function makeCancelButton(job, label, keyPrefix) {
  const button = element("button", "button small secondary", "Cancel");
  button.type = "button";
  button.disabled = port === null || job.id === "";
  button.setAttribute("aria-label", label);
  if (job.id !== "") button.dataset.focusKey = `${keyPrefix}:${job.id}`;
  button.addEventListener("click", () => {
    if (post({ type: "CANCEL_JOB", jobId: job.id })) {
      announce(`Cancel requested for ${job.id}.`);
    }
  });
  return button;
}

function renderActiveJob() {
  ui.activeJob.replaceChildren();
  const jobs =
    state.activeJobs.length > 0
      ? state.activeJobs
      : state.activeJob !== null
        ? [state.activeJob]
        : [];

  if (jobs.length === 0) {
    ui.activeJob.append(element("p", "empty", "No advice running."));
    return;
  }

  if (jobs.length > 1) {
    ui.activeJob.append(
      element("p", "muted small", `${jobs.length} active jobs across the owned Gemini tab pool`),
    );
  }

  for (const job of jobs) {
    const card = element("div", "job-row");
    const main = element("div", "job-main");
    const header = element("div", "job-header");
    const title = element("h3", "job-title", job.id ? `Job ${job.id}` : "Active advice");
    const badges = element("div", "badge-row");
    badges.append(makeBadge(humanizeStatus(job.state), jobStateTone(job.state)));
    if (job.surface === "task") badges.append(makeBadge("Task surface", "task"));
    if (job.lane === "long") badges.append(makeBadge("Long lane", "warn"));
    header.append(title, badges);
    main.append(header);

    if (job.promptPreview) main.append(element("p", "job-preview", job.promptPreview));

    main.append(buildStageRail(job.state));
    main.append(element("p", "muted small", describeJobTiming(job)));
    card.append(main);

    if (job.id) {
      card.append(makeCancelButton(job, `Cancel active job ${job.id}`, "cancel-active"));
    }
    ui.activeJob.append(card);
  }
}

function renderQueue() {
  ui.queueList.replaceChildren();

  for (const job of state.queue.slice(0, MAX_QUEUE_RENDER)) {
    const item = element("li", "job-row");
    const main = element("div", "job-main");

    const header = element("div", "job-row-header");
    header.append(element("span", "job-id", job.id));
    header.append(makeBadge(humanizeStatus(job.state), jobStateTone(job.state)));
    if (job.surface === "task") header.append(makeBadge("Task", "task"));
    main.append(header);

    if (job.promptPreview) main.append(element("p", "job-preview", job.promptPreview));
    main.append(element("p", "muted small", describeJobTiming(job)));

    item.append(main, makeCancelButton(job, `Cancel queued job ${job.id}`, "cancel-queued"));
    ui.queueList.append(item);
  }

  if (state.queue.length > MAX_QUEUE_RENDER) {
    ui.queueList.append(
      element("li", "muted small", `+${state.queue.length - MAX_QUEUE_RENDER} more queued jobs`),
    );
  }

  ui.queueCount.textContent = String(state.queue.length);
  ui.queueEmpty.hidden = state.queue.length > 0;
}

function renderLastResult() {
  ui.lastResult.replaceChildren();
  const result = state.lastResult;

  if (result === null) {
    ui.lastResult.append(element("p", "empty", "Nothing returned yet."));
    return;
  }

  const header = element("div", "job-header");
  header.append(element("h3", "job-title", result.jobId ? `Job ${result.jobId}` : "Latest advice"));
  const badges = element("div", "badge-row");
  if (result.state) badges.append(makeBadge(humanizeStatus(result.state), jobStateTone(result.state)));
  if (result.surface === "task") badges.append(makeBadge("Task surface", "task"));
  header.append(badges);
  ui.lastResult.append(header);

  const meta = [];
  if (result.elapsedMs !== null) meta.push(`took ${formatDuration(result.elapsedMs)}`);
  if (result.at !== null) meta.push(`finished ${relativeTime(result.at)} (${formatClock(result.at)})`);
  if (meta.length > 0) ui.lastResult.append(element("p", "muted small", meta.join(" · ")));

  if (result.preview) {
    const preview = element("pre", "result-preview", result.preview);
    preview.tabIndex = 0;
    preview.dataset.focusKey = "last-result-preview";
    preview.setAttribute("aria-label", "Last result preview");
    ui.lastResult.append(preview);
  } else {
    ui.lastResult.append(element("p", "empty", "No preview text in the last result."));
  }
}

function renderCounts() {
  const entries = [
    ["Queued", state.counts.queued],
    ["Active", state.counts.active],
    ["Completed", state.counts.completed],
    ["Failed", state.counts.failed],
    ["Audit events", state.counts.audit],
  ];

  ui.counts.replaceChildren();
  for (const [label, value] of entries) {
    const pair = element("div", "count");
    pair.append(element("dt", "", label), element("dd", "", String(value)));
    ui.counts.append(pair);
  }
}

function renderControls() {
  const paused = state.settings.paused;
  const canCommand = port !== null;

  ui.pauseButton.textContent = paused ? "Resume queue" : "Pause queue";
  ui.pauseButton.setAttribute("aria-pressed", String(paused));
  ui.pauseButton.classList.toggle("is-active", paused);
  ui.pauseButton.disabled = !canCommand;
  ui.stopButton.disabled = !canCommand;
  ui.clearQueue.disabled = !canCommand || state.queue.length === 0;

  ui.taskCapability.dataset.tone = state.capabilities.taskAvailable ? "task" : "idle";
  ui.taskCapability.textContent = state.capabilities.taskAvailable
    ? "Tasks surface available"
    : "Tasks surface not detected";

  ui.openGemini.disabled = !canCommand && !api?.tabs?.create;
  ui.openOptions.disabled = !canCommand && !api?.runtime?.openOptionsPage;
}

// ---------------------------------------------------------------------------
// Announcements and top-level render
// ---------------------------------------------------------------------------

function announce(message) {
  const value = cleanText(message, 240);
  if (!value || value === lastAnnouncement) return;
  lastAnnouncement = value;
  ui.liveStatus.textContent = value;
}

function stateSummary() {
  const parts = [port === null ? "Console disconnected" : "Console connected"];
  parts.push(state.bridge.connected ? "bridge connected" : "bridge offline");
  parts.push(state.tab.ready ? "Gemini tab ready" : "Gemini tab not ready");
  parts.push(`sign-in ${humanizeStatus(state.gemini.status)}`);
  if (state.settings.paused) parts.push("queue paused");
  if (state.activeJobs.length > 0) {
    const states = [...new Set(state.activeJobs.map((job) => humanizeStatus(job.state)))].join("/");
    parts.push(
      `${state.activeJobs.length} active ${state.activeJobs.length === 1 ? "job" : "jobs"} ${states}`,
    );
  }
  if (state.tabs.length > 0) {
    parts.push(`${state.tabs.length} ${state.tabs.length === 1 ? "tab" : "tabs"} in pool`);
  }
  parts.push(state.queue.length === 0 ? "no advice queued" : `${state.queue.length} advice queued`);
  return parts.join(", ");
}

/**
 * Focus protection across re-renders: replaced containers (active job, queue,
 * last result) carry data-focus-key on their focusable children, so a patch
 * that arrives while a Cancel button or the result preview is focused can put
 * focus back on the equivalent element.
 */
function captureFocusKey() {
  const active = document.activeElement;
  const dataset = active && typeof active === "object" ? active.dataset : null;
  return dataset && typeof dataset.focusKey === "string" ? dataset.focusKey : "";
}

function restoreFocusKey(key) {
  if (!key) return;
  for (const node of document.querySelectorAll("[data-focus-key]")) {
    if (node.dataset.focusKey === key && typeof node.focus === "function") {
      node.focus();
      return;
    }
  }
}

function render() {
  const focusKey = captureFocusKey();
  renderConnection();
  renderControls();
  renderActiveJob();
  renderQueue();
  renderLastResult();
  renderCounts();
  restoreFocusKey(focusKey);
  announce(stateSummary());
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

ui.pauseButton.addEventListener("click", () => {
  const paused = !state.settings.paused;
  if (post({ type: "SET_PAUSED", paused })) {
    announce(paused ? "Pause requested." : "Resume requested.");
  }
});

ui.stopButton.addEventListener("click", () => {
  if (post({ type: "STOP_ALL" })) announce("Stop all requested.");
});

ui.clearQueue.addEventListener("click", () => {
  if (post({ type: "CLEAR_QUEUE" })) announce("Clear queue requested.");
});

ui.openGemini.addEventListener("click", () => {
  if (post({ type: "OPEN_GEMINI" })) return;

  const tabs = api?.tabs;
  if (tabs && typeof tabs.create === "function") {
    try {
      Promise.resolve(tabs.create({ url: GEMINI_URL, active: false })).catch(() => {
        announce("Could not open Gemini.");
      });
      announce("Opening Gemini in a background tab.");
    } catch {
      announce("Could not open Gemini.");
    }
    return;
  }

  announce("Gemini tab is unavailable.");
});

ui.openOptions.addEventListener("click", () => {
  const runtime = api?.runtime;
  if (runtime && typeof runtime.openOptionsPage === "function") {
    try {
      Promise.resolve(runtime.openOptionsPage()).catch(() => announce("Could not open options."));
      return;
    } catch {
      announce("Could not open options.");
      return;
    }
  }
  if (post({ type: "OPEN_OPTIONS" })) announce("Options requested.");
  else announce("Options page is unavailable.");
});

// Secondary push channel: the background may broadcast state to all extension
// pages with runtime messaging instead of targeting this port. Handling both is
// harmless (state messages are replacements, not increments). Only privileged
// extension contexts are accepted: a content script shares our extension id but
// carries sender.tab, and must never be able to forge state here.
if (api?.runtime?.onMessage?.addListener) {
  api.runtime.onMessage.addListener((message, sender) => {
    if (!isTrustedUiSender(sender)) return false;
    handleMessage(message);
    return false;
  });
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (port === null) {
    reconnectDelay = RECONNECT_MIN_MS;
    connect();
  } else {
    post({ type: "GET_STATE" });
  }
});

connect();
