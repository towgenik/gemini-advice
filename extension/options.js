/**
 * gemini-advice options page.
 *
 * Runtime messaging contract with the background service worker:
 *   GET_STATE      -> { ok: true, state, settings, diagnostics }
 *   SAVE_SETTINGS  <- { settings: { defaultWaitMs, settleMs, maxConcurrentJobs,
 *                                  maxConcurrentLongJobs, surface, captureMedia, paused? } }
 *   DIAGNOSTICS    -> { ok: true, diagnostics: { bridgeConnected, extensionId, version,
 *                                              nativeHostPath, activeJobs, runningJobs,
 *                                              queuedJobs, maxConcurrentJobs,
 *                                              maxConcurrentLongJobs, poolTabs, lastError } }
 *
 * The state is the canonical background shape:
 *   {bridge:{connected,instanceId?}, tab:{ready,url?,groupId?,tabId?},
 *    tabs:[tabSummary], gemini:{status}, queue:[jobSummary],
 *    activeJobs:[jobSummary], activeJob (legacy alias), paused, lastResult,
 *    settings, capabilities, counts}
 *
 * The background may push updates with
 *   { type: "STATE" | "STATE_UPDATE" | "STATE_PATCH" | "STATE_SNAPSHOT", state }
 *   { type: "SETTINGS_CHANGED", settings }
 * and this page also accepts a pushed { type: "DIAGNOSTICS", diagnostics } message.
 *
 * All dynamic text is written with textContent: this page never injects HTML.
 * There is no polling loop; updates arrive from messages, button presses or
 * one-shot UI feedback timers.
 */

const runtime = globalThis.browser?.runtime ?? globalThis.chrome?.runtime ?? null;

const DEFAULTS = Object.freeze({
  defaultWaitMs: 180000,
  settleMs: 250,
  maxConcurrentJobs: 3,
  maxConcurrentLongJobs: 1,
  surface: "chat",
  captureMedia: false,
});

const LIMITS = Object.freeze({
  defaultWaitMs: Object.freeze({ min: 15000, max: 1800000 }),
  settleMs: Object.freeze({ min: 50, max: 3000 }),
  maxConcurrentJobs: Object.freeze({ min: 1, max: 3 }),
  maxConcurrentLongJobs: Object.freeze({ min: 1, max: 3 }),
});

const SURFACES = new Set(["chat", "task", "auto"]);

const elements = {
  status: document.getElementById("status"),
  refreshState: document.getElementById("refresh-state"),
  bridgeStatus: document.getElementById("bridge-status"),
  tabStatus: document.getElementById("tab-status"),
  loginStatus: document.getElementById("login-status"),
  pauseStatus: document.getElementById("pause-status"),
  togglePause: document.getElementById("toggle-pause"),
  form: document.getElementById("settings-form"),
  defaultWait: document.getElementById("default-wait"),
  settle: document.getElementById("settle"),
  maxConcurrentJobs: document.getElementById("max-concurrent-jobs"),
  maxConcurrentLongJobs: document.getElementById("max-concurrent-long-jobs"),
  captureMedia: document.getElementById("capture-media"),
  saveSettings: document.getElementById("save-settings"),
  refreshDiagnostics: document.getElementById("refresh-diagnostics"),
  diagBridge: document.getElementById("diag-bridge"),
  diagExtensionId: document.getElementById("diag-extension-id"),
  diagVersion: document.getElementById("diag-version"),
  diagNativeHost: document.getElementById("diag-native-host"),
  diagActiveJobs: document.getElementById("diag-active-jobs"),
  diagLastError: document.getElementById("diag-last-error"),
  diagnosticsSummary: document.getElementById("diagnostics-summary"),
  resetSettings: document.getElementById("reset-settings"),
};

const surfaceRadios = [...document.querySelectorAll('input[name="surface"]')];
const copyButtons = [...document.querySelectorAll("[data-copy-target]")];

/**
 * Media capture needs Chrome's downloads interception for native downloads and
 * the offscreen API for blob materialization. Firefox has neither offscreen nor
 * `downloads.onDeterminingFilename`, so the setting stays disabled there with
 * an explanation instead of pretending to save media.
 */
function captureMediaSupport() {
  const downloads = globalThis.browser?.downloads ?? globalThis.chrome?.downloads ?? null;
  const offscreen = globalThis.browser?.offscreen ?? globalThis.chrome?.offscreen ?? null;
  if (downloads === null || downloads.onDeterminingFilename === undefined) {
    return { supported: false, reason: "this browser does not support download interception" };
  }
  if (offscreen === null) {
    return { supported: false, reason: "this browser does not support offscreen documents" };
  }
  return { supported: true, reason: "" };
}

const captureSupport = captureMediaSupport();

/** Last settings applied from the background (paused may be null when unknown). */
let currentSettings = { ...DEFAULTS, paused: null };
/** True while the user has unsaved edits, so pushed state never clobbers the form. */
let formDirty = false;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstRecord(...values) {
  return values.find(isRecord) ?? null;
}

function firstBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return null;
}

function truncateText(value, maxLength) {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function errorMessage(error) {
  return error instanceof Error && error.message ? error.message : String(error);
}

/**
 * True only for messages from this extension's privileged contexts (the
 * service worker or another extension page). Content scripts share the
 * extension id but always carry `sender.tab`, so they are rejected; when the
 * browser reports `sender.url`, it must be an origin this extension owns.
 */
function isTrustedUiSender(sender) {
  if (!sender || runtime === null || sender.id !== runtime.id) return false;
  if (sender.tab !== undefined && sender.tab !== null) return false;
  const url = sender.url;
  if (typeof url === "string" && url.length > 0 && typeof runtime.getURL === "function") {
    const base = runtime.getURL("");
    if (base && !url.startsWith(base)) return false;
  }
  return true;
}

/**
 * Parse and clamp a numeric setting.
 * @returns {{value: number, adjusted: boolean}} `adjusted` is true when the
 *   input was non-numeric or outside the allowed range.
 */
function clampNumber(raw, { min, max }, fallback) {
  const parsed = typeof raw === "number" ? raw : Number.parseFloat(String(raw ?? "").trim());
  if (!Number.isFinite(parsed)) return { value: fallback, adjusted: true };
  const rounded = Math.round(parsed);
  const value = Math.min(max, Math.max(min, rounded));
  return { value, adjusted: value !== rounded };
}

function setStatus(message, tone = "info") {
  elements.status.textContent = message;
  elements.status.dataset.tone = tone;
}

function setBusy(button, isBusy) {
  if (!button) return;
  button.disabled = isBusy;
}

// ---------------------------------------------------------------------------
// Payload normalization (tolerant of small shape differences in the worker)
// ---------------------------------------------------------------------------

/**
 * Normalize only the fields actually present, so a partial payload (for
 * example SETTINGS_CHANGED carrying just `paused`) can never overwrite the
 * other saved settings with UI defaults. Absent fields are null.
 */
function normalizeSettings(raw) {
  const source = isRecord(raw) ? raw : {};
  const rawMaxJobs = source.maxConcurrentJobs ?? source.maxConcurrent;
  const maxConcurrentJobs =
    rawMaxJobs === undefined
      ? null
      : clampNumber(rawMaxJobs, LIMITS.maxConcurrentJobs, DEFAULTS.maxConcurrentJobs).value;
  const longLimit = Object.freeze({
    min: LIMITS.maxConcurrentLongJobs.min,
    max: Math.min(
      LIMITS.maxConcurrentLongJobs.max,
      maxConcurrentJobs ?? LIMITS.maxConcurrentJobs.max,
    ),
  });
  return {
    defaultWaitMs:
      source.defaultWaitMs === undefined
        ? null
        : clampNumber(source.defaultWaitMs, LIMITS.defaultWaitMs, DEFAULTS.defaultWaitMs).value,
    settleMs:
      source.settleMs === undefined
        ? null
        : clampNumber(source.settleMs, LIMITS.settleMs, DEFAULTS.settleMs).value,
    maxConcurrentJobs,
    maxConcurrentLongJobs:
      source.maxConcurrentLongJobs === undefined
        ? null
        : clampNumber(
            source.maxConcurrentLongJobs,
            longLimit,
            Math.min(DEFAULTS.maxConcurrentLongJobs, longLimit.max),
          ).value,
    surface: SURFACES.has(source.surface) ? source.surface : null,
    captureMedia: typeof source.captureMedia === "boolean" ? source.captureMedia : null,
    paused: typeof source.paused === "boolean" ? source.paused : null,
  };
}

/** Fill present fields from `next`, keeping the previous value otherwise. */
function mergeSettings(previous, next) {
  const merged = { ...previous };
  if (!isRecord(next)) return merged;
  for (const key of Object.keys(merged)) {
    const value = next[key];
    if (value !== null && value !== undefined) merged[key] = value;
  }
  if (
    typeof merged.maxConcurrentJobs === "number" &&
    typeof merged.maxConcurrentLongJobs === "number" &&
    merged.maxConcurrentLongJobs > merged.maxConcurrentJobs
  ) {
    merged.maxConcurrentLongJobs = merged.maxConcurrentJobs;
  }
  return merged;
}

function formatError(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return truncateText(value, 300);
  if (isRecord(value)) {
    const code = typeof value.code === "string" ? value.code : "";
    const message = typeof value.message === "string" ? value.message : "";
    const text = [code, message].filter((part) => part.length > 0).join(": ");
    return text.length > 0 ? truncateText(text, 300) : "Unspecified error";
  }
  return truncateText(String(value), 300);
}

/**
 * Keep only the sanitized diagnostics fields the page can display. Unknown
 * keys (including anything secret-bearing) are dropped.
 */
function normalizeDiagnostics(raw) {
  if (!isRecord(raw)) return null;
  const source = isRecord(raw.diagnostics) ? raw.diagnostics : raw;
  const out = {};

  if (typeof source.bridgeConnected === "boolean") out.bridgeConnected = source.bridgeConnected;
  if (typeof source.extensionId === "string" && source.extensionId.length > 0) {
    out.extensionId = truncateText(source.extensionId, 128);
  }
  if (typeof source.version === "string" && source.version.length > 0) {
    out.version = truncateText(source.version, 32);
  }
  if (typeof source.nativeHostPath === "string" && source.nativeHostPath.length > 0) {
    out.nativeHostPath = truncateText(source.nativeHostPath, 512);
  }
  for (const key of [
    "activeJobs",
    "runningJobs",
    "queuedJobs",
    "maxConcurrentJobs",
    "maxConcurrentLongJobs",
    "poolTabs",
  ]) {
    if (typeof source[key] === "number" && Number.isFinite(source[key])) {
      out[key] = Math.max(0, Math.trunc(source[key]));
    }
  }
  const lastError = formatError(source.lastError);
  if (lastError !== null) out.lastError = lastError;

  return Object.keys(out).length > 0 ? out : null;
}

function normalizeStateResponse(response) {
  const root = isRecord(response) ? response : {};
  const snapshot = firstRecord(root.snapshot);
  const state = firstRecord(root.state, root.status, snapshot?.state) ?? {};
  const settingsSource = firstRecord(root.settings, state.settings, snapshot?.settings);
  const settings =
    settingsSource === null
      ? typeof state.paused === "boolean"
        ? normalizeSettings({ paused: state.paused })
        : null
      : normalizeSettings(settingsSource);
  const diagnostics = normalizeDiagnostics(firstRecord(root.diagnostics, state.diagnostics, snapshot?.diagnostics));
  return { state, settings, diagnostics };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function badge(element, text, tone) {
  element.textContent = text;
  element.className = `badge badge--${tone}`;
}

function describeLogin(signedIn, loginState) {
  if (signedIn === true) return { text: "Signed in", tone: "ok" };
  if (signedIn === false) return { text: "Sign-in needed", tone: "warn" };
  if (loginState !== null) {
    const normalized = loginState.toLowerCase();
    if (["signed_in", "signed-in", "logged_in", "ok", "ready", "authenticated"].includes(normalized)) {
      return { text: "Signed in", tone: "ok" };
    }
    if (["login_required", "signed_out", "needs_login", "unauthenticated", "logged_out"].includes(normalized)) {
      return { text: "Sign-in needed", tone: "warn" };
    }
    if (["captcha_required", "captcha"].includes(normalized)) {
      return { text: "CAPTCHA required", tone: "warn" };
    }
    return { text: truncateText(loginState, 40), tone: "unknown" };
  }
  return { text: "Unknown", tone: "unknown" };
}

function renderPause(settings) {
  const paused = settings.paused;
  badge(
    elements.pauseStatus,
    paused === true ? "Paused" : paused === false ? "Active" : "Unknown",
    paused === true ? "warn" : paused === false ? "ok" : "unknown",
  );
  elements.togglePause.textContent = paused === true ? "Resume advice" : "Pause advice";
}

function renderConnection(state, settings, diagnostics) {
  const bridgeState = isRecord(state.bridge) ? state.bridge : {};
  const tabState = isRecord(state.tab) ? state.tab : {};
  const geminiState = isRecord(state.gemini) ? state.gemini : {};

  const bridge = firstBoolean(bridgeState.connected, state.bridgeConnected, diagnostics?.bridgeConnected);
  badge(
    elements.bridgeStatus,
    bridge === true ? "Connected" : bridge === false ? "Not connected" : "Unknown",
    bridge === true ? "ok" : bridge === false ? "warn" : "unknown",
  );

  const tabOpen = firstBoolean(tabState.ready, state.tabOpen, state.geminiTabOpen);
  badge(
    elements.tabStatus,
    tabOpen === true ? "Open" : tabOpen === false ? "Not open" : "Unknown",
    tabOpen === true ? "ok" : tabOpen === false ? "warn" : "unknown",
  );

  const login = describeLogin(
    firstBoolean(state.signedIn),
    typeof geminiState.status === "string"
      ? geminiState.status
      : typeof state.loginState === "string"
        ? state.loginState
        : null,
  );
  badge(elements.loginStatus, login.text, login.tone);

  renderPause(settings);
}

function renderDiagnostics(diagnostics) {
  const diag = diagnostics ?? null;
  elements.diagBridge.textContent =
    diag && typeof diag.bridgeConnected === "boolean"
      ? diag.bridgeConnected
        ? "Connected"
        : "Not connected"
      : "Not reported";
  elements.diagExtensionId.textContent = diag?.extensionId ?? "Not reported";
  elements.diagVersion.textContent = diag?.version ?? "Not reported";
  elements.diagNativeHost.textContent = diag?.nativeHostPath ?? "Not reported";
  if (diag && diag.activeJobs !== undefined) {
    const parts = [String(diag.activeJobs)];
    if (diag.runningJobs !== undefined) {
      parts.push(
        diag.maxConcurrentJobs !== undefined
          ? `${diag.runningJobs} running/${diag.maxConcurrentJobs} max`
          : `${diag.runningJobs} running`,
      );
    }
    if (diag.maxConcurrentLongJobs !== undefined) parts.push(`long lane ${diag.maxConcurrentLongJobs}`);
    if (diag.queuedJobs !== undefined) parts.push(`${diag.queuedJobs} queued`);
    if (diag.poolTabs !== undefined) parts.push(`${diag.poolTabs} pool tabs`);
    elements.diagActiveJobs.textContent = parts.join(" · ");
  } else {
    elements.diagActiveJobs.textContent = "Not reported";
  }
  elements.diagLastError.textContent = diag?.lastError ?? "None reported";

  if (diag === null) {
    elements.diagnosticsSummary.textContent = "No diagnostics reported yet.";
    return;
  }

  const bridgeText =
    typeof diag.bridgeConnected === "boolean" ? (diag.bridgeConnected ? "connected" : "not connected") : "unknown";
  const versionText = diag.version ? ` v${diag.version}` : "";
  const summary = [
    `bridge: ${bridgeText}`,
    `extension: ${diag.extensionId ?? "unknown"}${versionText}`,
    `native host: ${diag.nativeHostPath ?? "unknown"}`,
    `active jobs: ${diag.activeJobs ?? "unknown"}`,
  ];
  if (diag.runningJobs !== undefined) {
    summary.push(
      `running jobs: ${diag.runningJobs}${diag.maxConcurrentJobs !== undefined ? `/${diag.maxConcurrentJobs}` : ""} (long lane ${diag.maxConcurrentLongJobs ?? "unknown"})`,
    );
  }
  if (diag.queuedJobs !== undefined) summary.push(`queued jobs: ${diag.queuedJobs}`);
  if (diag.poolTabs !== undefined) summary.push(`pool tabs: ${diag.poolTabs}`);
  summary.push(`last error: ${diag.lastError ?? "none"}`);
  elements.diagnosticsSummary.textContent = summary.join("\n");
}

function populateForm(settings) {
  elements.defaultWait.value = String(settings.defaultWaitMs);
  elements.settle.value = String(settings.settleMs);
  elements.maxConcurrentJobs.value = String(settings.maxConcurrentJobs);
  elements.maxConcurrentLongJobs.value = String(settings.maxConcurrentLongJobs);
  for (const radio of surfaceRadios) radio.checked = radio.value === settings.surface;
  elements.captureMedia.checked = captureSupport.supported && settings.captureMedia === true;
}

function readFormSettings() {
  const wait = clampNumber(elements.defaultWait.value, LIMITS.defaultWaitMs, DEFAULTS.defaultWaitMs);
  const settle = clampNumber(elements.settle.value, LIMITS.settleMs, DEFAULTS.settleMs);
  const maxJobs = clampNumber(
    elements.maxConcurrentJobs.value,
    LIMITS.maxConcurrentJobs,
    DEFAULTS.maxConcurrentJobs,
  );
  const longLimit = Object.freeze({
    min: LIMITS.maxConcurrentLongJobs.min,
    max: Math.min(LIMITS.maxConcurrentLongJobs.max, maxJobs.value),
  });
  const longJobs = clampNumber(
    elements.maxConcurrentLongJobs.value,
    longLimit,
    Math.min(DEFAULTS.maxConcurrentLongJobs, longLimit.max),
  );
  const surface = surfaceRadios.find((radio) => radio.checked)?.value;
  return {
    settings: {
      defaultWaitMs: wait.value,
      settleMs: settle.value,
      maxConcurrentJobs: maxJobs.value,
      maxConcurrentLongJobs: longJobs.value,
      surface: SURFACES.has(surface) ? surface : DEFAULTS.surface,
      captureMedia: captureSupport.supported && elements.captureMedia.checked,
    },
    adjusted: wait.adjusted || settle.adjusted || maxJobs.adjusted || longJobs.adjusted,
  };
}

// ---------------------------------------------------------------------------
// Runtime messaging
// ---------------------------------------------------------------------------

async function request(message) {
  if (runtime === null || typeof runtime.sendMessage !== "function") {
    throw new Error("extension messaging is unavailable on this page");
  }
  const response = await runtime.sendMessage(message);
  if (isRecord(response) && response.ok === false) {
    const reason =
      typeof response.error === "string"
        ? response.error
        : typeof response.message === "string"
          ? response.message
          : "request failed";
    throw new Error(reason);
  }
  return response;
}

/** Last known canonical state and diagnostics, kept across partial pushes. */
let currentState = {};
let currentDiagnostics = null;

function applyState(payload, { updateForm = true } = {}) {
  if (isRecord(payload.state)) {
    currentState = { ...currentState, ...payload.state };
  }
  if (payload.settings !== null) {
    currentSettings = mergeSettings(currentSettings, payload.settings);
    if (updateForm && !formDirty) populateForm(currentSettings);
  }
  if (typeof currentState.paused === "boolean" && currentSettings.paused === null) {
    currentSettings = { ...currentSettings, paused: currentState.paused };
  }
  if (isRecord(payload.diagnostics)) {
    currentDiagnostics = payload.diagnostics;
    renderDiagnostics(currentDiagnostics);
  }
  renderConnection(currentState, currentSettings, currentDiagnostics);
}

async function refreshState({ quiet = false } = {}) {
  setBusy(elements.refreshState, true);
  try {
    const response = await request({ type: "GET_STATE" });
    applyState(normalizeStateResponse(response), { updateForm: !formDirty });
    if (!quiet) setStatus("Status refreshed.", "ok");
  } catch (error) {
    setStatus(`Could not load state: ${errorMessage(error)}`, "error");
  } finally {
    setBusy(elements.refreshState, false);
  }
}

async function refreshDiagnostics() {
  setBusy(elements.refreshDiagnostics, true);
  try {
    const response = await request({ type: "DIAGNOSTICS" });
    currentDiagnostics = normalizeDiagnostics(response);
    renderDiagnostics(currentDiagnostics);
    setStatus("Diagnostics refreshed.", "ok");
  } catch (error) {
    setStatus(`Could not load diagnostics: ${errorMessage(error)}`, "error");
  } finally {
    setBusy(elements.refreshDiagnostics, false);
  }
}

function surfaceLabel(value) {
  if (value === "task") return "Tasks";
  if (value === "auto") return "Auto";
  return "Chat";
}

async function onSave(event) {
  event.preventDefault();
  if (elements.saveSettings.disabled) return;

  const { settings, adjusted } = readFormSettings();
  setBusy(elements.saveSettings, true);
  setStatus("Saving settings…", "info");
  try {
    const response = await request({ type: "SAVE_SETTINGS", settings });
    const normalized = normalizeStateResponse(response);
    currentSettings = mergeSettings(
      currentSettings,
      normalized.settings ?? normalizeSettings(settings),
    );
    formDirty = false;
    applyState({ ...normalized, settings: currentSettings }, { updateForm: true });
    populateForm(currentSettings);
    const savedSurface = surfaceLabel(currentSettings.surface);
    const concurrency = `${currentSettings.maxConcurrentJobs} concurrent jobs (long lane ${currentSettings.maxConcurrentLongJobs})`;
    setStatus(
      adjusted
        ? `Settings saved with default surface ${savedSurface}, ${concurrency}. Out-of-range values were clamped to the allowed limits.`
        : `Settings saved. Default surface: ${savedSurface}; ${concurrency}.`,
      "ok",
    );
  } catch (error) {
    setStatus(`Could not save settings: ${errorMessage(error)}`, "error");
  } finally {
    setBusy(elements.saveSettings, false);
  }
}

async function onTogglePause() {
  if (elements.togglePause.disabled) return;
  const next = currentSettings.paused !== true;
  setBusy(elements.togglePause, true);
  try {
    await request({ type: "SAVE_SETTINGS", settings: { paused: next } });
    currentSettings = { ...currentSettings, paused: next };
    renderPause(currentSettings);
    setStatus(next ? "Advice processing paused." : "Advice processing resumed.", "ok");
  } catch (error) {
    setStatus(`Could not change pause state: ${errorMessage(error)}`, "error");
  } finally {
    setBusy(elements.togglePause, false);
  }
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

const copyTimers = new Map();

function selectElementText(element) {
  if (!element) return;
  element.focus();
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}

function flashCopyLabel(button, label) {
  if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent;
  button.textContent = label;
  const existing = copyTimers.get(button);
  if (existing !== undefined) clearTimeout(existing);
  copyTimers.set(
    button,
    setTimeout(() => {
      button.textContent = button.dataset.originalLabel;
      delete button.dataset.originalLabel;
      copyTimers.delete(button);
    }, 2000),
  );
}

async function copyFromTarget(button) {
  const target = document.getElementById(button.dataset.copyTarget);
  if (!target) return;
  const text = target.textContent ?? "";

  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
    selectElementText(target);
    setStatus("Clipboard unavailable - the text is selected; press Ctrl+C to copy.", "warn");
    return;
  }

  try {
    await navigator.clipboard.writeText(text);
    flashCopyLabel(button, "Copied");
    setStatus("Copied to clipboard.", "ok");
  } catch {
    selectElementText(target);
    setStatus("Copy failed - the text is selected; press Ctrl+C to copy.", "error");
  }
}

// ---------------------------------------------------------------------------
// Reset to defaults (two-step confirmation, no blocking dialogs)
// ---------------------------------------------------------------------------

let resetArmed = false;
let resetTimer = 0;

function disarmReset() {
  resetArmed = false;
  if (resetTimer !== 0) {
    clearTimeout(resetTimer);
    resetTimer = 0;
  }
  elements.resetSettings.textContent = "Reset to defaults";
}

async function onReset() {
  if (!resetArmed) {
    resetArmed = true;
    elements.resetSettings.textContent = "Confirm reset";
    setStatus("Press “Confirm reset” again to restore the default settings.", "warn");
    resetTimer = setTimeout(disarmReset, 6000);
    return;
  }

  disarmReset();
  populateForm(DEFAULTS);
  formDirty = false;
  setBusy(elements.resetSettings, true);
  setStatus("Restoring defaults…", "info");
  try {
    const response = await request({ type: "SAVE_SETTINGS", settings: { ...DEFAULTS } });
    currentSettings = mergeSettings(currentSettings, DEFAULTS);
    formDirty = false;
    applyState(normalizeStateResponse(response), { updateForm: true });
    populateForm(currentSettings);
    setStatus("Default settings restored.", "ok");
  } catch (error) {
    populateForm(currentSettings);
    setStatus(`Could not restore defaults: ${errorMessage(error)}`, "error");
  } finally {
    setBusy(elements.resetSettings, false);
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function init() {
  populateForm(DEFAULTS);

  if (!captureSupport.supported) {
    elements.captureMedia.checked = false;
    elements.captureMedia.disabled = true;
    elements.captureMedia.title = `Generated media capture is unavailable: ${captureSupport.reason}.`;
  }

  elements.refreshState.addEventListener("click", () => {
    void refreshState();
  });
  elements.refreshDiagnostics.addEventListener("click", () => {
    void refreshDiagnostics();
  });
  elements.togglePause.addEventListener("click", () => {
    void onTogglePause();
  });
  elements.resetSettings.addEventListener("click", () => {
    void onReset();
  });
  elements.form.addEventListener("submit", (event) => {
    void onSave(event);
  });
  elements.form.addEventListener("input", () => {
    formDirty = true;
  });
  elements.form.addEventListener("change", () => {
    formDirty = true;
  });
  for (const button of copyButtons) {
    button.addEventListener("click", () => {
      void copyFromTarget(button);
    });
  }

  if (runtime !== null && runtime.onMessage && typeof runtime.onMessage.addListener === "function") {
    runtime.onMessage.addListener((message, sender) => {
      if (!isTrustedUiSender(sender)) return;
      if (!isRecord(message)) return;
      if (
        message.type === "STATE" ||
        message.type === "STATE_UPDATE" ||
        message.type === "STATE_PATCH" ||
        message.type === "STATE_SNAPSHOT" ||
        message.type === "SETTINGS_CHANGED"
      ) {
        applyState(normalizeStateResponse(message), { updateForm: !formDirty });
      } else if (message.type === "DIAGNOSTICS") {
        currentDiagnostics = normalizeDiagnostics(message);
        renderDiagnostics(currentDiagnostics);
      }
    });
  }

  void refreshState({ quiet: true });
}

init();
