"use strict";

/**
 * gemini-advice toolbar popup.
 *
 * Messaging contract with the background service worker:
 *
 *   popup -> SW   {type:"GET_STATE"}                  -> {ok:true, state, settings, diagnostics}
 *   popup -> SW   {type:"SET_PAUSED", paused}
 *   popup -> SW   {type:"STOP_ALL"}
 *   popup -> SW   {type:"CANCEL_JOB", jobId}
 *   popup -> SW   {type:"OPEN_GEMINI"}
 *   popup -> SW   {type:"OPEN_PANEL"}
 *   popup -> SW   {type:"OPEN_OPTIONS"}
 *   SW -> popup   {type:"STATE_SNAPSHOT"|"STATE", state}
 *   SW -> popup   {type:"STATE_PATCH"|"STATE_UPDATE", state}
 *   SW -> popup   {type:"SETTINGS_CHANGED", settings}
 *
 * The state shape is the canonical one produced by background.js:
 *   {bridge:{connected,instanceId?}, tab:{ready,url?,groupId?,tabId?},
 *    tabs:[tabSummary], gemini:{status}, queue:[jobSummary],
 *    activeJob: jobSummary|null (legacy alias for the oldest active job),
 *    activeJobs:[jobSummary], paused, lastResult, settings, capabilities,
 *    counts}
 *
 * The service worker is the single writer of state; this page only observes
 * and sends commands. Incoming state is untrusted input: every field is
 * type-checked and length-capped before use, and all DOM text is written with
 * textContent (never innerHTML). There is no polling loop. The only timer is a
 * one-shot one-second refresh of the oldest active job's elapsed-time label,
 * and it stops as soon as no active job has a start timestamp.
 */

const api = globalThis.browser ?? globalThis.chrome;

const GEMINI_STATUSES = new Set(["ready", "login_required", "captcha_required"]);
const MERGED_SECTIONS = new Set([
  "bridge",
  "tab",
  "gemini",
  "lastResult",
  "settings",
  "capabilities",
  "counts",
]);
const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STATE_MESSAGE_TYPES = new Set([
  "STATE_SNAPSHOT",
  "STATE_PATCH",
  "STATE",
  "STATE_UPDATE",
]);
const DEFAULT_MAX_TEXT = 300;

const elements = {
  pausedChip: document.getElementById("paused-chip"),
  badgeBridge: document.getElementById("badge-bridge"),
  badgeBridgeText: document.getElementById("badge-bridge-text"),
  badgeTab: document.getElementById("badge-tab"),
  badgeTabText: document.getElementById("badge-tab-text"),
  badgeGemini: document.getElementById("badge-gemini"),
  badgeGeminiText: document.getElementById("badge-gemini-text"),
  queueCount: document.getElementById("queue-count"),
  jobEmpty: document.getElementById("job-empty"),
  jobDetail: document.getElementById("job-detail"),
  jobState: document.getElementById("job-state"),
  jobElapsed: document.getElementById("job-elapsed"),
  jobPreview: document.getElementById("job-preview"),
  jobId: document.getElementById("job-id"),
  pauseButton: document.getElementById("pause-button"),
  cancelButton: document.getElementById("cancel-button"),
  stopButton: document.getElementById("stop-button"),
  openGeminiButton: document.getElementById("open-gemini-button"),
  openPanelButton: document.getElementById("open-panel-button"),
  openOptionsButton: document.getElementById("open-options-button"),
  lastState: document.getElementById("last-state"),
  lastAt: document.getElementById("last-at"),
  lastPreview: document.getElementById("last-preview"),
  status: document.getElementById("status"),
};

/** Normalized state from the last snapshot/patch, or null before the first. */
let state = null;
let elapsedTimer = null;
let commandInFlight = false;

// ---------------------------------------------------------------------------
// Guards for untrusted state fields
// ---------------------------------------------------------------------------

function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function asBoolean(value, fallback = false) {
  return typeof value === "boolean" ? value : fallback;
}

function asInteger(value) {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function asCount(value) {
  return asOptionalCount(value) ?? 0;
}

function asOptionalCount(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(9999, Math.max(0, Math.trunc(value)));
}

/** Single-line, control-stripped, length-capped text; undefined when empty. */
function asText(value, maxLength = DEFAULT_MAX_TEXT) {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

/** Epoch milliseconds from a number or an ISO-8601 string; undefined otherwise. */
function asTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1e12) return value;
  if (typeof value === "string" && value.length > 0 && value.length <= 40) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 1e12) return parsed;
  }
  return undefined;
}

function normalizeJob(value) {
  const job = asRecord(value);
  if (!job) return undefined;
  const id = asText(job.id, 64);
  if (!id) return undefined;
  return {
    id,
    state: asText(job.state, 40) ?? "unknown",
    surface: job.surface === "task" ? "task" : "chat",
    promptPreview: asText(job.promptPreview, 200),
    createdAt: asTimestamp(job.createdAt),
    startedAt: asTimestamp(job.startedAt),
    lane: job.lane === "long" || job.lane === "short" ? job.lane : undefined,
    tabId: asInteger(job.tabId),
  };
}

function normalizeJobs(value, limit) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value.slice(0, limit)) {
    const job = normalizeJob(item);
    if (job) out.push(job);
  }
  return out;
}

/** Queue is an array of job summaries in the canonical state shape. */
function normalizeQueue(value) {
  return normalizeJobs(value, 100);
}

/** Owned tab-pool summaries from the canonical `tabs` array. */
function normalizeTabs(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value.slice(0, 8)) {
    const tab = asRecord(item);
    if (!tab) continue;
    const tabId = asInteger(tab.tabId ?? tab.id);
    if (tabId === undefined) continue;
    out.push({
      tabId,
      windowId: asInteger(tab.windowId),
      groupId: asInteger(tab.groupId),
      state: asText(tab.state, 24) ?? "unknown",
      url: asText(tab.url, 300),
      conversationId: asText(tab.conversationId, 120),
      leaseJobId: asText(tab.leaseJobId, 64),
    });
  }
  return out;
}

function normalizeSettings(value) {
  const settings = asRecord(value);
  if (!settings) return undefined;
  const out = {};
  let count = 0;
  for (const [key, item] of Object.entries(settings)) {
    if (count >= 20) break;
    const safeKey = asText(key, 40);
    if (!safeKey) continue;
    if (typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) {
      out[safeKey] = item;
      count += 1;
    } else if (typeof item === "string") {
      out[safeKey] = asText(item, 120) ?? "";
      count += 1;
    }
  }
  return out;
}

function normalizeState(value) {
  const raw = asRecord(value) ?? {};
  const bridge = asRecord(raw.bridge) ?? {};
  const tab = asRecord(raw.tab) ?? {};
  const gemini = asRecord(raw.gemini) ?? {};
  const counts = asRecord(raw.counts) ?? {};
  const capabilities = asRecord(raw.capabilities) ?? {};
  const lastResult = asRecord(raw.lastResult);
  const geminiStatus = asText(gemini.status, 32);
  const queue = normalizeQueue(raw.queue);
  const activeJobs = normalizeJobs(raw.activeJobs, 20);
  const legacyActiveJob = normalizeJob(raw.activeJob) ?? null;
  if (activeJobs.length === 0 && legacyActiveJob) activeJobs.push(legacyActiveJob);
  const activeJob = legacyActiveJob ?? activeJobs[0] ?? null;

  return {
    bridge: {
      connected: asBoolean(bridge.connected, false),
      instanceId: asText(bridge.instanceId, 64),
    },
    tab: {
      ready: asBoolean(tab.ready, false),
      url: asText(tab.url, 300),
      groupId: asInteger(tab.groupId),
      tabId: asInteger(tab.tabId),
    },
    tabs: normalizeTabs(raw.tabs),
    gemini: {
      status: geminiStatus && GEMINI_STATUSES.has(geminiStatus) ? geminiStatus : "unknown",
    },
    queue,
    activeJob,
    activeJobs,
    paused: asBoolean(raw.paused, false),
    lastResult: lastResult
      ? {
          state: asText(lastResult.state, 40) ?? "unknown",
          answerPreview: asText(lastResult.answerPreview, 300),
          at: asTimestamp(lastResult.at),
        }
      : null,
    settings: normalizeSettings(raw.settings),
    capabilities: {
      taskAvailable: asBoolean(capabilities.taskAvailable, false),
    },
    counts: {
      // The visible queue and active job list are authoritative; a stale patch
      // can never leave Stop enabled for work that no longer exists.
      queued: queue.length,
      active: activeJobs.length,
      done: asCount(counts.done),
    },
  };
}

/**
 * Merge a patch into the previous state. Section objects merge one level
 * (bridge, tab, gemini, lastResult, settings, capabilities, counts); arrays
 * (queue, activeJobs, tabs) replace wholesale, an explicit null clears a
 * value, and the legacy activeJob alias merges only while it keeps the same
 * id. Prototype-mutating keys are ignored. The result is normalized
 * afterwards, so a malformed patch cannot smuggle in arbitrary values.
 */
function mergeState(base, patch) {
  const merged = { ...(asRecord(base) ?? {}) };
  const patchHasActiveJobs = Array.isArray(patch.activeJobs);
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_PATCH_KEYS.has(key) || value === undefined) continue;
    if (key === "activeJob") {
      const previous = asRecord(merged.activeJob);
      const next = asRecord(value);
      // Merge only while it is clearly the same job; an id change (or an
      // explicit null) replaces, so progress never leaks across jobs.
      merged.activeJob =
        previous && next && (next.id === undefined || next.id === previous.id)
          ? { ...previous, ...next }
          : value;
      // Compatibility for a legacy patch that updates only activeJob.
      if (!patchHasActiveJobs) {
        merged.activeJobs = next ? [merged.activeJob] : [];
      }
      continue;
    }
    if (key === "lastResult") {
      // A result record is atomic: avoid stale previews from an earlier job.
      merged.lastResult = value;
      continue;
    }
    if (Array.isArray(value) || value === null) {
      merged[key] = value;
      continue;
    }
    if (MERGED_SECTIONS.has(key)) {
      const previous = asRecord(merged[key]);
      const next = asRecord(value);
      if (previous && next) merged[key] = { ...previous, ...next };
      else if (next) merged[key] = next;
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/** Heuristic for command responses that carry a complete state rather than a patch. */
function looksLikeFullState(value) {
  const record = asRecord(value);
  return Boolean(
    record &&
      asRecord(record.bridge) &&
      asRecord(record.gemini) &&
      Array.isArray(record.queue) &&
      (Object.prototype.hasOwnProperty.call(record, "activeJob") || Array.isArray(record.activeJobs)) &&
      typeof record.paused === "boolean",
  );
}

function applyState(value, mode) {
  const incoming = asRecord(value);
  if (!incoming) return;
  const merged = mode === "patch" && state !== null ? mergeState(state, incoming) : incoming;
  state = normalizeState(merged);
  render();
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function formatDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const two = (value) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
}

function displayOrigin(url) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.origin === "null" ? undefined : parsed.origin;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function setBadge(element, textElement, tone, label, title) {
  element.classList.remove("badge--ok", "badge--warn", "badge--bad", "badge--unknown");
  element.classList.add(`badge--${tone}`);
  textElement.textContent = label;
  if (typeof title === "string" && title.length > 0) element.title = title;
  else element.removeAttribute("title");
}

function renderBadges() {
  const bridge = state?.bridge;
  if (!bridge) {
    setBadge(elements.badgeBridge, elements.badgeBridgeText, "unknown", "Bridge ?", "Bridge status unknown");
  } else if (bridge.connected) {
    setBadge(
      elements.badgeBridge,
      elements.badgeBridgeText,
      "ok",
      "Bridge on",
      bridge.instanceId ? `Connected to bridge instance ${bridge.instanceId}` : "Connected to the local bridge",
    );
  } else {
    setBadge(elements.badgeBridge, elements.badgeBridgeText, "bad", "Bridge off", "Local bridge not connected");
  }

  const tab = state?.tab;
  if (!tab) {
    setBadge(elements.badgeTab, elements.badgeTabText, "unknown", "Tab ?", "Gemini tab status unknown");
  } else if (tab.ready) {
    const details = displayOrigin(tab.url);
    const poolCount = state.tabs.length;
    const poolNote =
      poolCount > 0 ? ` (${poolCount} owned ${poolCount === 1 ? "tab" : "tabs"} in the pool)` : "";
    setBadge(
      elements.badgeTab,
      elements.badgeTabText,
      "ok",
      "Gemini tab",
      `${details || "Gemini tab ready"}${poolNote}`,
    );
  } else {
    setBadge(elements.badgeTab, elements.badgeTabText, "warn", "No tab", "No Gemini tab is attached");
  }

  const geminiStatus = state?.gemini?.status ?? "unknown";
  if (!state) {
    setBadge(elements.badgeGemini, elements.badgeGeminiText, "unknown", "Gemini ?", "Gemini status unknown");
  } else if (geminiStatus === "ready") {
    setBadge(elements.badgeGemini, elements.badgeGeminiText, "ok", "Gemini ready", "Gemini is ready");
  } else if (geminiStatus === "login_required") {
    setBadge(elements.badgeGemini, elements.badgeGeminiText, "warn", "Sign in", "Sign in to Gemini to continue");
  } else if (geminiStatus === "captcha_required") {
    setBadge(elements.badgeGemini, elements.badgeGeminiText, "bad", "CAPTCHA", "Gemini requires a CAPTCHA");
  } else {
    setBadge(elements.badgeGemini, elements.badgeGeminiText, "unknown", "Gemini ?", "Gemini status unknown");
  }
}

function renderPause() {
  const paused = state?.paused === true;
  elements.pausedChip.hidden = !paused;
  elements.pauseButton.textContent = paused ? "Resume" : "Pause";
  elements.pauseButton.setAttribute("aria-label", paused ? "Resume the job queue" : "Pause the job queue");
}

/** Oldest active job: the canonical alias, with activeJobs as fallback. */
function primaryActiveJob() {
  return state?.activeJob ?? state?.activeJobs[0] ?? null;
}

function renderQueue() {
  if (!state) {
    elements.queueCount.textContent = "Queue --";
    return;
  }
  const parts = [];
  const activeCount = state.activeJobs.length;
  if (state.queue.length > 0) parts.push(`${state.queue.length} queued`);
  if (activeCount > 0) parts.push(`${activeCount} running`);
  if (state.tabs.length > 1) parts.push(`${state.tabs.length} tabs`);
  elements.queueCount.textContent = parts.length === 0 ? "Queue empty" : parts.join(" · ");
}

function renderElapsed() {
  const job = primaryActiveJob();
  if (!job) {
    elements.jobElapsed.textContent = "";
    return;
  }
  if (job.startedAt === undefined) {
    elements.jobElapsed.textContent = "running";
    return;
  }
  elements.jobElapsed.textContent = formatDuration(Date.now() - job.startedAt);
}

/** One-shot display refresh while any active job has a start timestamp. */
function scheduleElapsed() {
  if (elapsedTimer !== null) {
    clearTimeout(elapsedTimer);
    elapsedTimer = null;
  }
  const jobs = state?.activeJobs ?? [];
  renderElapsed();
  if (jobs.some((job) => job.startedAt !== undefined)) {
    elapsedTimer = setTimeout(() => {
      elapsedTimer = null;
      scheduleElapsed();
    }, 1000);
  }
}

/** Compact per-job cancel list, created without changing the existing IDs. */
let activeJobList = null;

function renderActiveJobList(jobs) {
  if (!elements.jobDetail) return;
  if (!activeJobList) {
    activeJobList = document.createElement("ul");
    activeJobList.id = "active-job-list";
    activeJobList.className = "job__list";
    activeJobList.setAttribute("aria-label", "Active jobs");
    elements.jobDetail.append(activeJobList);
  }
  activeJobList.replaceChildren();
  if (jobs.length <= 1) {
    activeJobList.hidden = true;
    return;
  }
  activeJobList.hidden = false;
  for (const job of jobs) {
    const item = document.createElement("li");
    item.className = "job__list-item";
    const label = document.createElement("span");
    label.className = "job__list-label";
    const parts = [job.id, job.surface === "task" ? "task" : "chat", job.state];
    if (job.lane === "long") parts.push("long lane");
    label.textContent = parts.join(" · ");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button";
    button.dataset.jobId = job.id;
    button.setAttribute("aria-label", `Cancel job ${job.id}`);
    button.textContent = "Cancel";
    button.addEventListener("click", () => {
      if (commandInFlight) return;
      void runCommand(
        { type: "CANCEL_JOB", jobId: job.id },
        { pendingLabel: `Cancelling job ${job.id}…` },
      );
    });
    item.append(label, button);
    activeJobList.append(item);
  }
}

function renderJob() {
  const job = primaryActiveJob();
  const activeJobs = state?.activeJobs ?? [];
  elements.jobDetail.hidden = !job;
  elements.jobEmpty.hidden = Boolean(job);
  if (!job) {
    elements.jobState.textContent = "";
    elements.jobId.textContent = "";
    elements.jobPreview.textContent = "";
    elements.jobPreview.hidden = true;
  } else {
    const label = job.surface === "task" ? "task" : "chat";
    const lane = job.lane === "long" ? " · long lane" : "";
    elements.jobState.textContent = `${label} · ${job.state}${lane}`;
    elements.jobId.textContent =
      activeJobs.length > 1 ? `${job.id} (${activeJobs.length} active)` : job.id;
    if (job.promptPreview) {
      elements.jobPreview.textContent = job.promptPreview;
      elements.jobPreview.hidden = false;
    } else {
      elements.jobPreview.textContent = "";
      elements.jobPreview.hidden = true;
    }
  }
  renderActiveJobList(activeJobs);
  scheduleElapsed();
}

function renderLastResult() {
  const result = state?.lastResult;
  if (!result) {
    elements.lastState.textContent = "Nothing yet.";
    elements.lastAt.textContent = "";
    elements.lastPreview.textContent = "";
    elements.lastPreview.hidden = true;
    return;
  }
  elements.lastState.textContent = result.state;
  elements.lastAt.textContent =
    result.at === undefined
      ? ""
      : new Date(result.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (result.answerPreview) {
    elements.lastPreview.textContent = result.answerPreview;
    elements.lastPreview.hidden = false;
  } else {
    elements.lastPreview.textContent = "";
    elements.lastPreview.hidden = true;
  }
}

function renderButtons() {
  const hasState = state !== null;
  const busy = commandInFlight;
  const job = primaryActiveJob();
  const pending = state?.queue.length ?? 0;
  const active = state?.activeJobs?.length ?? state?.counts.active ?? (job ? 1 : 0);

  elements.pauseButton.disabled = busy || !hasState;
  elements.cancelButton.disabled = busy || !job;
  elements.cancelButton.title =
    active > 1 ? `Cancel oldest active job (${job ? job.id : ""})` : job ? "Cancel active job" : "";
  elements.stopButton.disabled = busy || !(job || pending > 0 || active > 0);
  elements.openGeminiButton.disabled = busy;
  elements.openPanelButton.disabled = busy;
  elements.openOptionsButton.disabled = busy;
}

function render() {
  renderBadges();
  renderPause();
  renderQueue();
  renderJob();
  renderLastResult();
  renderButtons();
}

function setStatus(text, tone) {
  elements.status.textContent = text;
  elements.status.classList.toggle("status--error", tone === "error");
  elements.status.classList.toggle("status--ok", tone === "ok");
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function describeSendError(error) {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  if (/Receiving end does not exist|Could not establish connection/i.test(raw)) {
    return "Background is not responding.";
  }
  if (/Extension context invalidated/i.test(raw)) {
    return "Extension was reloaded; reopen the popup.";
  }
  const detail = asText(raw, 100);
  return detail ? `Background unavailable: ${detail}` : "Background unavailable.";
}

async function sendCommand(message, options = {}) {
  if (!api?.runtime?.sendMessage) {
    setStatus("Extension runtime unavailable.", "error");
    return null;
  }
  if (options.pendingLabel) setStatus(options.pendingLabel);
  try {
    const response = await api.runtime.sendMessage(message);
    const record = asRecord(response);
    if (!record) {
      setStatus("Command sent.");
      return null;
    }
    if (record.ok === false) {
      const reason = asText(record.error, 120) ?? asText(record.message, 120) ?? "unknown error";
      setStatus(`Command failed: ${reason}`, "error");
      return record;
    }
    if (asRecord(record.state)) {
      applyState(record.state, looksLikeFullState(record.state) ? "snapshot" : "patch");
    }
    const responseSettings = asRecord(record.settings);
    if (responseSettings) {
      const patch = { settings: responseSettings };
      if (typeof responseSettings.paused === "boolean") patch.paused = responseSettings.paused;
      applyState(patch, "patch");
    }
    if (options.successLabel) setStatus(options.successLabel, "ok");
    else if (record.ok === true) setStatus("Done.", "ok");
    else setStatus("Command sent.");
    return record;
  } catch (error) {
    setStatus(describeSendError(error), "error");
    return null;
  }
}

async function runCommand(message, options) {
  if (commandInFlight) return;
  commandInFlight = true;
  renderButtons();
  try {
    await sendCommand(message, options);
  } finally {
    commandInFlight = false;
    renderButtons();
  }
}

async function openSidePanel() {
  if (commandInFlight) return;
  commandInFlight = true;
  renderButtons();
  try {
    const sidePanel = api?.sidePanel;
    if (sidePanel && typeof sidePanel.open === "function") {
      try {
        const currentWindow =
          typeof api.windows?.getCurrent === "function" ? await api.windows.getCurrent() : null;
        const windowId = asInteger(currentWindow?.id);
        if (windowId !== undefined) {
          await sidePanel.open({ windowId });
          setStatus("Side panel opened.", "ok");
          return;
        }
      } catch {
        // Fall through to the background command.
      }
    }
    await sendCommand({ type: "OPEN_PANEL" }, { pendingLabel: "Opening side panel…" });
  } finally {
    commandInFlight = false;
    renderButtons();
  }
}

async function openOptions() {
  if (commandInFlight) return;
  commandInFlight = true;
  renderButtons();
  try {
    if (typeof api?.runtime?.openOptionsPage !== "function") {
      await sendCommand({ type: "OPEN_OPTIONS" }, { pendingLabel: "Opening options…" });
      return;
    }
    await api.runtime.openOptionsPage();
    setStatus("Options opened.", "ok");
  } catch {
    setStatus("Could not open options.", "error");
  } finally {
    commandInFlight = false;
    renderButtons();
  }
}

// ---------------------------------------------------------------------------
// Wiring and startup
// ---------------------------------------------------------------------------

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

function listenForState() {
  if (!api?.runtime?.onMessage?.addListener) return;
  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isTrustedUiSender(sender)) return false;
    const record = asRecord(message);
    if (!record) return false;

    if (record.type === "SETTINGS_CHANGED") {
      const settings = asRecord(record.settings);
      if (!settings) return false;
      const patch = { settings };
      if (typeof settings.paused === "boolean") patch.paused = settings.paused;
      applyState(patch, "patch");
      if (typeof sendResponse === "function") sendResponse({ ok: true });
      return false;
    }

    if (!STATE_MESSAGE_TYPES.has(record.type)) return false;
    const incoming = asRecord(record.state);
    const incomingSettings = asRecord(record.settings);
    if (!incoming && !incomingSettings) return false;
    if (incoming) {
      // Only an explicit snapshot replaces; every other alias merges, so a
      // partial STATE / STATE_UPDATE can never wipe the rest of the state.
      applyState(incoming, record.type === "STATE_SNAPSHOT" ? "snapshot" : "patch");
    }
    if (incomingSettings) {
      const patch = { settings: incomingSettings };
      if (typeof incomingSettings.paused === "boolean") patch.paused = incomingSettings.paused;
      applyState(patch, "patch");
    }
    if (typeof sendResponse === "function") sendResponse({ ok: true });
    return false;
  });
}

function wireEvents() {
  elements.pauseButton.addEventListener("click", () => {
    const paused = state?.paused === true;
    void runCommand(
      { type: "SET_PAUSED", paused: !paused },
      { pendingLabel: paused ? "Resuming…" : "Pausing…" },
    );
  });

  elements.cancelButton.addEventListener("click", () => {
    const jobId = primaryActiveJob()?.id;
    if (!jobId) return;
    void runCommand({ type: "CANCEL_JOB", jobId }, { pendingLabel: `Cancelling job ${jobId}…` });
  });

  elements.stopButton.addEventListener("click", () => {
    void runCommand({ type: "STOP_ALL" }, { pendingLabel: "Stopping all jobs…" });
  });

  elements.openGeminiButton.addEventListener("click", () => {
    void runCommand({ type: "OPEN_GEMINI" }, { pendingLabel: "Opening Gemini…" });
  });

  elements.openPanelButton.addEventListener("click", () => {
    void openSidePanel();
  });

  elements.openOptionsButton.addEventListener("click", () => {
    void openOptions();
  });

  window.addEventListener("pagehide", () => {
    if (elapsedTimer !== null) {
      clearTimeout(elapsedTimer);
      elapsedTimer = null;
    }
  });
}

async function requestInitialState() {
  if (!api?.runtime?.sendMessage) {
    setStatus("Extension runtime unavailable.", "error");
    return;
  }
  setStatus("Loading state…");
  try {
    const response = await api.runtime.sendMessage({ type: "GET_STATE" });
    const record = asRecord(response);
    if (record && record.ok === true && asRecord(record.state)) {
      applyState(record.state, "snapshot");
      setStatus("Ready.", "ok");
    } else if (record && record.ok === false) {
      const reason = asText(record.error, 120) ?? "unknown error";
      setStatus(`Background error: ${reason}`, "error");
    } else {
      setStatus("Background returned no state.", "error");
    }
  } catch (error) {
    setStatus(describeSendError(error), "error");
  } finally {
    render();
  }
}

function init() {
  listenForState();
  wireEvents();
  render();
  void requestInitialState();
}

init();
