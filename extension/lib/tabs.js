// extension/lib/tabs.js
//
// Dedicated Gemini tab and tab-group ownership.
//
// The extension drives a small bounded pool of Gemini tabs (default max 3)
// inside one owned normal window that is never focused; on Chromium all pool
// tabs live in one tab group titled "gemini-advice". `ensureGeminiTab()` keeps
// the single-tab API while `openPoolTab()` adds/reuses tabs in the owned window.
// Chrome cannot keep a tab both pinned and grouped (grouping unpins, pinning
// ungroups), so grouped tabs are muted, non-discardable and active within the
// owned window where possible but are never pinned; pinning is only a fallback
// when tabGroups is unavailable or grouping fails (for example Firefox).
// Nothing here adopts a user tab: a tab is ours only when this module tracked
// it or it belongs to our titled group, and `ensureGeminiTab()` additionally
// requires the https://gemini.google.com origin before reusing one.
//
// Browser APIs are injected (`api`), so the module runs in the MV3 service
// worker with `browser.tabs` / `browser.windows` / `browser.tabGroups` and in
// zero-dep Node tests with in-memory fakes. API methods are expected to return
// promises (Chrome MV3 and Firefox both support that form).
//
// Ownership hints kept in this module live only for the current service
// worker lifetime. Durable ids belong in store.js; callers rehydrate by
// passing `tabId` and/or `groupId` back in.

/** Title of the dedicated tab group. */
export const TAB_GROUP_TITLE = "gemini-advice";

/** Color of the dedicated tab group (one of the Chrome tabGroups colors). */
export const TAB_GROUP_COLOR = "purple";

/** The Gemini web app entry point. */
export const GEMINI_APP_URL = "https://gemini.google.com/app";

/** Bounded pool defaults: at most three concurrent leased Gemini tabs. */
export const DEFAULT_TAB_POOL_SIZE = 3;
export const MAX_TAB_POOL_SIZE = 3;

/** Fixed error codes carried by `TabsError`. */
export const TABS_ERROR_CODES = Object.freeze([
  "api_missing",
  "api_failed",
  "invalid_url",
  "invalid_tab",
  "invalid_group",
  "invalid_window",
  "tab_missing",
  "tab_not_owned",
]);

/**
 * Typed tab/window/group error. `code` is one of `TABS_ERROR_CODES`; unknown
 * codes collapse to `api_failed` so callers can always switch on it.
 */
export class TabsError extends Error {
  /**
   * @param {string} code one of TABS_ERROR_CODES
   * @param {string} [message] short, already-sanitized description
   * @param {unknown} [detail] optional structured detail (never page content)
   */
  constructor(code, message, detail) {
    // Normalize once so the message and the code never disagree: an empty or
    // unknown code is reported as api_failed in both.
    const normalizedCode = TABS_ERROR_CODES.includes(code) ? code : "api_failed";
    super(
      typeof message === "string" && message.length > 0
        ? message
        : `${normalizedCode}: tab operation failed`,
    );
    this.name = "TabsError";
    this.code = normalizedCode;
    if (detail !== undefined) this.detail = detail;
  }
}

// Chrome's "no group" value for tab.groupId.
const TAB_GROUP_ID_NONE = -1;

// In-memory ownership hints for this service-worker lifetime only.
const trackedTabIds = new Set();
const trackedWindowIds = new Set();
const trackedGroupIds = new Set();
const knownGroupTitles = new Map();

function runtimeApi(api) {
  const runtime = api ?? globalThis.browser ?? globalThis.chrome;
  if (!runtime || typeof runtime !== "object") {
    throw new TabsError("api_missing", "no browser extension API is available");
  }
  const tabs = runtime.tabs;
  if (!tabs || typeof tabs.get !== "function" || typeof tabs.query !== "function") {
    throw new TabsError("api_missing", "tabs.get and tabs.query are required");
  }
  return runtime;
}

function apiFailure(operation, error) {
  const reason =
    error instanceof Error && typeof error.message === "string"
      ? error.message.trim().slice(0, 300)
      : "";
  return new TabsError(
    "api_failed",
    reason.length > 0 ? `${operation} failed: ${reason}` : `${operation} failed`,
  );
}

function assertTabId(tabId, { required = false } = {}) {
  if (tabId === undefined || tabId === null) {
    if (required) throw new TabsError("invalid_tab", "tabId is required");
    return;
  }
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new TabsError("invalid_tab", "tabId must be a non-negative integer");
  }
}

function assertGroupId(groupId) {
  if (groupId === undefined || groupId === null) return;
  if (!Number.isInteger(groupId) || groupId < 0) {
    throw new TabsError("invalid_group", "groupId must be a non-negative integer");
  }
}

function assertWindowId(windowId) {
  if (windowId === undefined || windowId === null) return;
  if (!Number.isInteger(windowId) || windowId < 0) {
    throw new TabsError("invalid_window", "windowId must be a non-negative integer");
  }
}

/**
 * True only for credential-free https URLs on the exact gemini.google.com
 * host. Look-alike hosts (`gemini.google.com.evil.example`), userinfo tricks
 * and plain http are rejected by the URL parser, not by string matching.
 *
 * @param {unknown} url
 * @returns {boolean}
 */
export function isGeminiUrl(url) {
  if (typeof url !== "string" || url.length === 0 || url.length > 4096) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.hostname !== "gemini.google.com") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.port !== "") return false;
  return true;
}

function assertGeminiUrl(url, label = "url") {
  if (!isGeminiUrl(url)) {
    throw new TabsError("invalid_url", `${label} must be an https://gemini.google.com URL`);
  }
  return url;
}

async function getTabOrNull(api, tabId) {
  try {
    const tab = await api.tabs.get(tabId);
    return tab ?? null;
  } catch {
    return null;
  }
}

async function queryTabs(api, queryInfo) {
  try {
    const tabs = await api.tabs.query(queryInfo);
    return Array.isArray(tabs) ? tabs : [];
  } catch (error) {
    throw apiFailure("tabs.query", error);
  }
}

async function getGroup(api, groupId) {
  if (!Number.isInteger(groupId) || groupId < 0) return null;
  const groups = api.tabGroups;
  if (!groups || typeof groups.get !== "function") {
    const title = knownGroupTitles.get(groupId);
    return title === undefined ? null : { id: groupId, title };
  }
  try {
    const group = await groups.get(groupId);
    if (group && typeof group.title === "string") knownGroupTitles.set(groupId, group.title);
    return group ?? null;
  } catch {
    return null;
  }
}

async function isOwnedGroup(api, groupId) {
  if (!Number.isInteger(groupId) || groupId < 0) return false;
  if (trackedGroupIds.has(groupId)) return true;
  const group = await getGroup(api, groupId);
  return group?.title === TAB_GROUP_TITLE;
}

async function isOwnedTab(api, tab) {
  if (!tab || !Number.isInteger(tab.id)) return false;
  if (trackedTabIds.has(tab.id)) return true;
  return isOwnedGroup(api, tab.groupId);
}

function mutedValue(tab) {
  if (tab && tab.mutedInfo && typeof tab.mutedInfo === "object") {
    return tab.mutedInfo.muted === true;
  }
  return tab?.muted === true;
}

function rankTab(tab) {
  let score = 0;
  if (tab.pinned === true) score += 4;
  if (tab.active === true) score += 2;
  return score;
}

function preferredTab(a, b) {
  const byRank = rankTab(b) - rankTab(a);
  return byRank !== 0 ? byRank : a.id - b.id;
}

/**
 * Resolve one tab that this extension owns.
 *
 * Only a tracked tab id or a tab inside our titled group can match; a user tab
 * passed in `tabId` is ignored. A valid `tabId` wins over `groupId`; a stale or
 * foreign `groupId` is skipped instead of hiding that tab. With neither id
 * given, only our groups (looked up by title) are inspected - never the user's
 * other tabs.
 *
 * @param {object} api browser API (already resolved)
 * @param {{tabId?: number, groupId?: number, requireGeminiUrl?: boolean}} options
 * @returns {Promise<object|null>}
 */
async function resolveOwnedTab(api, { tabId, groupId, requireGeminiUrl = false } = {}) {
  const wantedGroupId = groupId === TAB_GROUP_ID_NONE ? undefined : groupId;
  assertTabId(tabId);
  assertGroupId(wantedGroupId);

  // A persisted tab id is the most specific hint: when it still resolves to an
  // owned tab, prefer it and never let a stale group id override it.
  if (tabId !== undefined) {
    const tab = await getTabOrNull(api, tabId);
    if (
      tab !== null &&
      Number.isInteger(tab.id) &&
      (!requireGeminiUrl || isGeminiUrl(tab.url)) &&
      (await isOwnedTab(api, tab))
    ) {
      return tab;
    }
  }

  const candidates = [];
  if (wantedGroupId !== undefined && (await isOwnedGroup(api, wantedGroupId))) {
    candidates.push(...(await queryTabs(api, { groupId: wantedGroupId })));
  }

  if (tabId === undefined && wantedGroupId === undefined) {
    candidates.push(...(await getOwnedTabs({ api })));
  }

  const valid = [];
  for (const tab of candidates) {
    if (!tab || !Number.isInteger(tab.id)) continue;
    if (requireGeminiUrl && !isGeminiUrl(tab.url)) continue;
    if (!(await isOwnedTab(api, tab))) continue;
    valid.push(tab);
  }
  valid.sort(preferredTab);
  return valid[0] ?? null;
}

/**
 * Find one owned Gemini tab by id and/or group id.
 *
 * A tab is returned only when it is tracked by this module or belongs to our
 * group, and its URL is on https://gemini.google.com. User tabs are never
 * adopted, even when their id is passed explicitly.
 *
 * @param {{api?: object, tabId?: number, groupId?: number}} [options]
 * @returns {Promise<object|null>} the tab, or null
 */
export async function findOwnedTab({ api, tabId, groupId } = {}) {
  const runtime = runtimeApi(api);
  return resolveOwnedTab(runtime, { tabId, groupId, requireGeminiUrl: true });
}

/**
 * Snapshot of an owned tab, or `{exists: false}` with null fields.
 *
 * Unlike `findOwnedTab()`, this reports an owned tab even when it currently
 * shows a non-Gemini page (for example a sign-in interstitial), because that
 * state matters to the driver.
 *
 * @param {{api?: object, tabId?: number, groupId?: number}} [options]
 * @returns {Promise<{exists: boolean, url: string|null, title: string|null,
 *   groupId: number|null, windowId: number|null, active: boolean|null,
 *   pinned: boolean|null, muted: boolean|null, discarded: boolean|null,
 *   frozen: boolean|null}>}
 */
export async function getTabState({ api, tabId, groupId } = {}) {
  const runtime = runtimeApi(api);
  const tab = await resolveOwnedTab(runtime, { tabId, groupId });
  if (tab === null) {
    return {
      exists: false,
      url: null,
      title: null,
      groupId: null,
      windowId: null,
      active: null,
      pinned: null,
      muted: null,
      discarded: null,
      frozen: null,
    };
  }
  return {
    exists: true,
    url: typeof tab.url === "string" ? tab.url : null,
    title: typeof tab.title === "string" ? tab.title.slice(0, 512) : null,
    groupId: Number.isInteger(tab.groupId) && tab.groupId >= 0 ? tab.groupId : null,
    windowId: Number.isInteger(tab.windowId) ? tab.windowId : null,
    active: tab.active === true,
    pinned: tab.pinned === true,
    muted: mutedValue(tab),
    discarded: tab.discarded === true,
    frozen: typeof tab.frozen === "boolean" ? tab.frozen : null,
  };
}

/**
 * True when a tab already has the dedicated configuration: muted and not
 * auto-discardable. Pinning is deliberately not required: Chromium unpins
 * tabs placed in a group and pinning would ungroup them, so grouped pool tabs
 * are always unpinned; pinning is only used in the no-group fallback.
 *
 * @param {object|null|undefined} tab
 * @returns {boolean}
 */
export function isPinnedConfig(tab) {
  if (!tab || typeof tab !== "object") return false;
  return mutedValue(tab) && tab.autoDiscardable === false;
}

/**
 * Every tab this extension owns, deduplicated by id and sorted by window/id.
 *
 * Combines in-memory tracked ids with tabs from groups titled
 * `TAB_GROUP_TITLE`. It never enumerates or inspects the user's other tabs.
 *
 * @param {{api?: object}} [options]
 * @returns {Promise<object[]>}
 */
export async function getOwnedTabs({ api } = {}) {
  const runtime = runtimeApi(api);
  const found = new Map();
  const add = (tab) => {
    if (tab && Number.isInteger(tab.id) && !found.has(tab.id)) found.set(tab.id, tab);
  };

  for (const tabId of [...trackedTabIds]) {
    const tab = await getTabOrNull(runtime, tabId);
    if (tab === null) trackedTabIds.delete(tabId);
    else add(tab);
  }

  const groupIds = new Set(trackedGroupIds);
  const groups = runtime.tabGroups;
  if (groups && typeof groups.query === "function") {
    try {
      const listed = await groups.query({ title: TAB_GROUP_TITLE });
      for (const group of Array.isArray(listed) ? listed : []) {
        if (!Number.isInteger(group?.id) || group.id < 0) continue;
        groupIds.add(group.id);
        if (typeof group.title === "string") knownGroupTitles.set(group.id, group.title);
      }
    } catch {
      // tabGroups query unavailable or denied: keep the tracked ids only.
    }
  }

  for (const groupId of groupIds) {
    if (!(await isOwnedGroup(runtime, groupId))) continue;
    try {
      const tabs = await runtime.tabs.query({ groupId });
      for (const tab of Array.isArray(tabs) ? tabs : []) add(tab);
    } catch {
      // The group may have vanished between the query and the read.
    }
  }

  return [...found.values()].sort(
    (a, b) => (a.windowId ?? 0) - (b.windowId ?? 0) || (a.id ?? 0) - (b.id ?? 0),
  );
}

async function windowIsOurs(api, windowId) {
  if (!Number.isInteger(windowId)) return false;
  if (trackedWindowIds.has(windowId)) return true;
  let tabs;
  try {
    tabs = await api.tabs.query({ windowId });
  } catch {
    return false;
  }
  if (!Array.isArray(tabs) || tabs.length === 0) return false;
  for (const tab of tabs) {
    if (!(await isOwnedTab(api, tab))) return false;
  }
  return true;
}

async function windowIsUnfocused(api, windowId) {
  if (!Number.isInteger(windowId)) return false;
  if (!api.windows || typeof api.windows.get !== "function") return false;
  try {
    const window = await api.windows.get(windowId);
    return window?.focused !== true;
  } catch {
    return false;
  }
}

/**
 * Apply the dedicated tab configuration without ever stealing focus.
 *
 * `activate` must only be true for a window this extension owns and that is
 * currently unfocused. `pin` is reserved for the no-group fallback (no
 * tabGroups API or grouping unavailable/failed): pinning a grouped tab in
 * Chromium ungroups it, and grouping a pinned tab unpins it, so the grouped
 * path must never touch `pinned` after grouping. `autoDiscardable` is
 * Chrome-specific, so a rejection of that one property is tolerated on engines
 * that do not know it.
 */
async function configureTab(api, tab, { activate = false, pin = false } = {}) {
  const patch = {};
  if (pin && tab.pinned !== true) patch.pinned = true;
  if (!mutedValue(tab)) patch.muted = true;
  if (activate && tab.active !== true) patch.active = true;
  if (tab.autoDiscardable !== false) patch.autoDiscardable = false;

  if (Object.keys(patch).length === 0) return tab;
  if (typeof api.tabs.update !== "function") {
    throw new TabsError("api_missing", "tabs.update is required");
  }

  try {
    const updated = await api.tabs.update(tab.id, patch);
    return updated ?? { ...tab, ...patch };
  } catch (error) {
    if (patch.autoDiscardable === undefined) throw apiFailure("tabs.update", error);
    delete patch.autoDiscardable;
    if (Object.keys(patch).length === 0) return tab;
    try {
      const updated = await api.tabs.update(tab.id, patch);
      return updated ?? { ...tab, ...patch };
    } catch (retryError) {
      throw apiFailure("tabs.update", retryError);
    }
  }
}

/**
 * Put a tab in our group (creating it when allowed) and enforce the group
 * title/color. Group APIs are optional: a missing or failing tabGroups API
 * leaves the tab usable and returns null instead of failing the whole claim.
 */
async function ensureTabGroup(api, tab, { windowId, groupId: wantedGroupId, allowCreate = true } = {}) {
  if (!tab || !Number.isInteger(tab.id)) return null;
  const groups = api.tabGroups;
  let groupId = Number.isInteger(tab.groupId) && tab.groupId >= 0 ? tab.groupId : null;

  if (groupId !== null) {
    if (!(await isOwnedGroup(api, groupId))) return null;
  } else if (
    allowCreate &&
    typeof api.tabs.group === "function" &&
    groups &&
    typeof groups.update === "function"
  ) {
    let targetGroupId = null;
    if (
      Number.isInteger(wantedGroupId) &&
      wantedGroupId >= 0 &&
      (await isOwnedGroup(api, wantedGroupId))
    ) {
      targetGroupId = wantedGroupId;
    }
    const options = { tabIds: [tab.id] };
    try {
      let created;
      if (targetGroupId !== null) {
        // Join our existing group in the owned window instead of creating a
        // second gemini-advice group per tab.
        try {
          created = await api.tabs.group({ ...options, groupId: targetGroupId });
          if (!(Number.isInteger(created) && created >= 0)) created = targetGroupId;
        } catch {
          created = null;
        }
      }
      if (created === null || created === undefined) {
        if (Number.isInteger(windowId)) {
          try {
            created = await api.tabs.group({ ...options, createProperties: { windowId } });
          } catch {
            // createProperties.windowId is optional; the tab is already in a window.
            created = await api.tabs.group(options);
          }
        } else {
          created = await api.tabs.group(options);
        }
      }
      if (Number.isInteger(created) && created >= 0) {
        groupId = created;
        trackedGroupIds.add(groupId);
      }
    } catch {
      groupId = null;
    }
  }

  if (groupId === null) return null;

  if (groups && typeof groups.update === "function") {
    try {
      await groups.update(groupId, {
        title: TAB_GROUP_TITLE,
        color: TAB_GROUP_COLOR,
        collapsed: false,
      });
      knownGroupTitles.set(groupId, TAB_GROUP_TITLE);
      trackedGroupIds.add(groupId);
    } catch {
      // The group exists but could not be renamed (for example the tabGroups
      // permission is missing). Keep the id; ownership stays tracked in memory.
    }
  }

  return groupId;
}

/**
 * Group first, then configure, so grouping never fights pinning.
 *
 * On Chromium, grouped tabs are never pinned (grouping unpins, pinning
 * ungroups); `pin` is set only when the tab ended up ungrouped because
 * tabGroups is unavailable (Firefox), grouping failed, or grouping was not
 * allowed in a window this extension does not own. A tab already sitting in a
 * foreign group is left in that group and not pinned.
 */
async function applyOwnedTabConfig(
  api,
  tab,
  { activate = false, windowId, groupId: wantedGroupId, allowCreate = true } = {},
) {
  let claimedGroupId = null;
  if (allowCreate) {
    claimedGroupId = await ensureTabGroup(api, tab, {
      windowId,
      groupId: wantedGroupId,
      allowCreate: true,
    });
  } else if (
    Number.isInteger(tab.groupId) &&
    tab.groupId >= 0 &&
    (await isOwnedGroup(api, tab.groupId))
  ) {
    claimedGroupId = tab.groupId;
  }

  const inForeignGroup =
    claimedGroupId === null && Number.isInteger(tab.groupId) && tab.groupId >= 0;
  const pin = claimedGroupId === null && !inForeignGroup;
  const configured = await configureTab(api, tab, { activate, pin });
  return { tab: configured, groupId: claimedGroupId };
}

/**
 * Open a Gemini tab in a brand-new normal window that is explicitly
 * unfocused. Returns null when no window could be created so the caller can
 * fall back to an inactive tab.
 */
async function createWindowTab(api, url) {
  if (!api.windows || typeof api.windows.create !== "function") return null;

  let created = null;
  try {
    created = await api.windows.create({ url, focused: false, type: "normal" });
  } catch {
    try {
      created = await api.windows.create({ focused: false, type: "normal" });
    } catch {
      return null;
    }
  }
  if (!created || !Number.isInteger(created.id)) return null;

  const windowId = created.id;
  trackedWindowIds.add(windowId);

  let tab = Array.isArray(created.tabs)
    ? (created.tabs.find((entry) => Number.isInteger(entry?.id)) ?? null)
    : null;

  if (tab === null && typeof api.tabs.query === "function") {
    try {
      const tabs = await api.tabs.query({ windowId });
      tab = (Array.isArray(tabs) ? tabs : []).find((entry) => Number.isInteger(entry?.id)) ?? null;
    } catch {
      tab = null;
    }
  }

  if (tab === null && typeof api.tabs.create === "function") {
    try {
      tab = await api.tabs.create({ windowId, url, active: true });
    } catch {
      tab = null;
    }
  }

  if (tab !== null && !isGeminiUrl(tab.url) && typeof api.tabs.update === "function") {
    try {
      tab = await api.tabs.update(tab.id, { url });
    } catch {
      // Leave the tab as created; the caller reports the real state.
    }
  }

  return { windowId, tab };
}

async function windowExists(api, windowId) {
  if (!Number.isInteger(windowId)) return false;
  if (api.windows && typeof api.windows.get === "function") {
    try {
      const win = await api.windows.get(windowId);
      return win !== null && win !== undefined;
    } catch {
      return false;
    }
  }
  try {
    const tabs = await api.tabs.query({ windowId });
    return Array.isArray(tabs) && tabs.length > 0;
  } catch {
    return false;
  }
}

/**
 * Open one additional tab in the extension-owned pool window, or create the
 * owned unfocused window when none is usable.
 *
 * Only a window this module owns can receive extra tabs; a user window is
 * never touched. Extra tabs are created inactive so opening a second job does
 * not flip the active tab, then muted, non-discardable and placed in the
 * `gemini-advice` group (joining the existing group when possible). Pinning is
 * applied only when the browser has no usable tabGroups/grouping fallback, so
 * tab group membership is never broken by a pin.
 *
 * @param {object} [options]
 * @param {object} [options.api]
 * @param {number|null} [options.windowId]
 * @param {number|null} [options.groupId]
 * @param {string} [options.url]
 * @returns {Promise<{tab: object|null, windowId: number|null, groupId: number|null,
 *   created: boolean, createdWindow: boolean}>}
 */
export async function openPoolTab({
  api,
  windowId,
  groupId,
  url,
} = {}) {
  const runtime = runtimeApi(api);
  const targetUrl = assertGeminiUrl(url ?? GEMINI_APP_URL, "url");

  let usableWindowId = null;
  if (Number.isInteger(windowId) && windowId >= 0) {
    if ((await windowIsOurs(runtime, windowId)) && (await windowExists(runtime, windowId))) {
      usableWindowId = windowId;
    }
  }

  if (usableWindowId !== null) {
    if (typeof runtime.tabs.create !== "function") {
      throw new TabsError("api_missing", "tabs.create is required to extend the Gemini pool");
    }
    let tab;
    try {
      tab = await runtime.tabs.create({ windowId: usableWindowId, url: targetUrl, active: false });
    } catch (error) {
      throw apiFailure("tabs.create", error);
    }
    if (!tab || !Number.isInteger(tab.id)) {
      throw new TabsError("api_failed", "tabs.create did not return a tab");
    }
    if (Number.isInteger(tab.windowId) && tab.windowId !== usableWindowId) {
      throw new TabsError("api_failed", "tabs.create returned a tab in another window");
    }
    trackedTabIds.add(tab.id);
    const applied = await applyOwnedTabConfig(runtime, tab, {
      activate: false,
      windowId: usableWindowId,
      groupId,
      allowCreate: true,
    });
    let configured = applied.tab;
    const refreshed = await getTabOrNull(runtime, configured.id);
    if (refreshed !== null) configured = refreshed;
    return {
      tab: configured,
      windowId: Number.isInteger(configured.windowId) ? configured.windowId : usableWindowId,
      groupId: applied.groupId,
      created: true,
      createdWindow: false,
    };
  }

  const opened = await createWindowTab(runtime, targetUrl);
  if (!opened || !opened.tab || !Number.isInteger(opened.tab.id)) {
    if (opened && Number.isInteger(opened.windowId)) {
      trackedWindowIds.delete(opened.windowId);
      if (runtime.windows && typeof runtime.windows.remove === "function") {
        try {
          await runtime.windows.remove(opened.windowId);
        } catch {
          // already gone
        }
      }
    }
    throw new TabsError("api_failed", "could not open an owned Gemini window");
  }
  const ownWindow = opened.windowId;
  trackedWindowIds.add(ownWindow);
  const activate = await windowIsUnfocused(runtime, ownWindow);
  const applied = await applyOwnedTabConfig(runtime, opened.tab, {
    activate,
    windowId: ownWindow,
    groupId,
    allowCreate: true,
  });
  let configured = applied.tab;
  trackedTabIds.add(configured.id);
  const refreshed = await getTabOrNull(runtime, configured.id);
  if (refreshed !== null) configured = refreshed;
  return {
    tab: configured,
    windowId: Number.isInteger(configured.windowId) ? configured.windowId : ownWindow,
    groupId: applied.groupId,
    created: true,
    createdWindow: true,
  };
}

/**
 * Claim or create the dedicated Gemini tab.
 *
 * An existing tab is reused only when it is already ours (tracked id or our
 * titled group) and shows a gemini.google.com URL. Otherwise a new normal
 * window is opened with `focused: false` and its tab is made active within that
 * unfocused owned window, muted and non-discardable, then grouped under
 * `TAB_GROUP_TITLE` when tabGroups is available. Pinning is only a fallback
 * when grouping is unavailable, fails, or is not allowed in a window this
 * extension does not own, because Chromium cannot keep a tab both pinned and
 * grouped. This never calls `windows.update()` and never activates a tab in a
 * window it does not own.
 *
 * When `createIfMissing` is false and nothing valid exists, all returned ids
 * are null and `created` is false.
 *
 * @param {object} [options]
 * @param {object} [options.api] browser API (defaults to browser ?? chrome)
 * @param {number} [options.tabId] previously tracked tab id
 * @param {number} [options.groupId] previously tracked group id
 * @param {string} [options.url] Gemini URL to open (defaults to GEMINI_APP_URL)
 * @param {string} [options.conversationUrl] more specific Gemini conversation URL
 * @param {boolean} [options.createIfMissing] create when nothing valid exists
 * @returns {Promise<{tab: object|null, windowId: number|null,
 *   groupId: number|null, created: boolean}>}
 */
export async function ensureGeminiTab({
  api,
  tabId,
  groupId,
  url,
  conversationUrl,
  createIfMissing = true,
} = {}) {
  const runtime = runtimeApi(api);
  const targetUrl = assertGeminiUrl(conversationUrl ?? url ?? GEMINI_APP_URL, "url");

  const existing = await findOwnedTab({ api: runtime, tabId, groupId });
  if (existing !== null) {
    trackedTabIds.add(existing.id);
    const ownWindow = await windowIsOurs(runtime, existing.windowId);
    const activate = ownWindow && (await windowIsUnfocused(runtime, existing.windowId));
    const applied = await applyOwnedTabConfig(runtime, existing, {
      activate,
      windowId: existing.windowId,
      groupId,
      allowCreate: ownWindow,
    });
    let tab = applied.tab;
    const refreshed = await getTabOrNull(runtime, tab.id);
    if (refreshed !== null) tab = refreshed;
    return {
      tab,
      windowId: Number.isInteger(tab.windowId) ? tab.windowId : null,
      groupId: applied.groupId,
      created: false,
    };
  }

  if (createIfMissing !== true) {
    return { tab: null, windowId: null, groupId: null, created: false };
  }

  const opened = await createWindowTab(runtime, targetUrl);
  let tab = opened?.tab ?? null;
  let windowId = opened?.windowId ?? null;
  // Only the window just created above is ours. The fallback below may put the
  // tab in an existing (user) window, so it must clear this before anything is
  // activated or grouped.
  let ownWindow = tab !== null;

  if (tab === null) {
    if (windowId !== null && runtime.windows && typeof runtime.windows.remove === "function") {
      try {
        await runtime.windows.remove(windowId);
      } catch {
        // Nothing else can be cleaned up safely.
      }
      trackedWindowIds.delete(windowId);
    }
    if (typeof runtime.tabs.create !== "function") {
      throw new TabsError("api_missing", "tabs.create is required to open the Gemini tab");
    }
    try {
      // Fallback only: an inactive tab in an existing window; never focused.
      tab = await runtime.tabs.create({ url: targetUrl, active: false });
    } catch (error) {
      throw apiFailure("tabs.create", error);
    }
    if (!tab || !Number.isInteger(tab.id)) {
      throw new TabsError("api_failed", "tabs.create did not return a tab");
    }
    windowId = Number.isInteger(tab.windowId) ? tab.windowId : null;
    ownWindow = false;
  }

  const activate = ownWindow && (await windowIsUnfocused(runtime, tab.windowId));
  const applied = await applyOwnedTabConfig(runtime, tab, {
    activate,
    windowId: tab.windowId ?? windowId,
    allowCreate: ownWindow,
  });
  let configured = applied.tab;
  trackedTabIds.add(configured.id);
  const refreshed = await getTabOrNull(runtime, configured.id);
  if (refreshed !== null) configured = refreshed;

  return {
    tab: configured,
    windowId: Number.isInteger(configured.windowId) ? configured.windowId : windowId,
    groupId: applied.groupId,
    created: true,
  };
}

/**
 * Navigate our own tab to a Gemini URL.
 *
 * The target must be https://gemini.google.com/* and the tab must already be
 * owned; a user tab is rejected with `tab_not_owned`.
 *
 * @param {{api?: object, tabId: number, url: string}} options
 * @returns {Promise<object>} the updated tab
 */
export async function navigateTab({ api, tabId, url } = {}) {
  const runtime = runtimeApi(api);
  assertTabId(tabId, { required: true });
  assertGeminiUrl(url);

  const tab = await getTabOrNull(runtime, tabId);
  if (tab === null) throw new TabsError("tab_missing", `tab ${tabId} does not exist`);
  if (!(await isOwnedTab(runtime, tab))) {
    throw new TabsError("tab_not_owned", `tab ${tabId} is not owned by gemini-advice`);
  }
  if (typeof runtime.tabs.update !== "function") {
    throw new TabsError("api_missing", "tabs.update is required");
  }

  try {
    const updated = await runtime.tabs.update(tabId, { url });
    return updated ?? { ...tab, url };
  } catch (error) {
    throw apiFailure("tabs.update", error);
  }
}

/**
 * Reopen a conversation in the dedicated tab.
 *
 * Reuses an owned tab when one exists (navigating it to `conversationUrl`) and
 * otherwise claims/creates the tab directly at that URL. The URL must be a
 * Gemini URL.
 *
 * @param {{api?: object, tabId?: number, groupId?: number, conversationUrl: string}} options
 * @returns {Promise<{tab: object, windowId: number|null, groupId: number|null,
 *   created: boolean, url: string}>}
 */
export async function reattachConversation({ api, tabId, groupId, conversationUrl } = {}) {
  const runtime = runtimeApi(api);
  assertGeminiUrl(conversationUrl, "conversationUrl");

  const existing = await resolveOwnedTab(runtime, { tabId, groupId });
  if (existing === null) {
    const ensured = await ensureGeminiTab({ api: runtime, tabId, groupId, conversationUrl });
    if (ensured.tab === null) {
      throw new TabsError("tab_missing", "could not open a Gemini tab");
    }
    return { ...ensured, url: conversationUrl };
  }

  const updated = await navigateTab({ api: runtime, tabId: existing.id, url: conversationUrl });
  const candidateGroupId =
    Number.isInteger(updated.groupId) && updated.groupId >= 0
      ? updated.groupId
      : Number.isInteger(existing.groupId) && existing.groupId >= 0
        ? existing.groupId
        : null;
  const ownedGroupId =
    candidateGroupId !== null && (await isOwnedGroup(runtime, candidateGroupId))
      ? candidateGroupId
      : null;
  return {
    tab: updated,
    windowId: Number.isInteger(updated.windowId) ? updated.windowId : (existing.windowId ?? null),
    groupId: ownedGroupId,
    created: false,
    url: conversationUrl,
  };
}

/**
 * Close one owned tab, and close its window when that window is one this
 * module created or adopted and only our tabs remain in it.
 *
 * Refuses to close a tab that is not ours and refuses a `windowId` that does
 * not match the tab's actual window, so a stale id can never close a user
 * window. A window known only through a matching group title is never closed.
 *
 * @param {{api?: object, tabId: number, windowId?: number}} options
 * @returns {Promise<{closed: boolean, windowClosed: boolean}>}
 */
export async function closeOwnTab({ api, tabId, windowId } = {}) {
  const runtime = runtimeApi(api);
  assertTabId(tabId, { required: true });
  assertWindowId(windowId);

  const tab = await getTabOrNull(runtime, tabId);
  if (tab === null) {
    trackedTabIds.delete(tabId);
    return { closed: false, windowClosed: false };
  }
  if (!(await isOwnedTab(runtime, tab))) {
    throw new TabsError("tab_not_owned", `tab ${tabId} is not owned by gemini-advice`);
  }

  const actualWindowId = Number.isInteger(tab.windowId) ? tab.windowId : null;
  if (windowId !== undefined && windowId !== null && windowId !== actualWindowId) {
    throw new TabsError("invalid_window", "windowId does not match the tab's window");
  }

  if (typeof runtime.tabs.remove !== "function") {
    throw new TabsError("api_missing", "tabs.remove is required");
  }
  try {
    await runtime.tabs.remove(tabId);
  } catch (error) {
    throw apiFailure("tabs.remove", error);
  }
  trackedTabIds.delete(tabId);

  let windowClosed = false;
  if (actualWindowId !== null) windowClosed = await closeWindowIfOnlyOurs(runtime, actualWindowId);
  return { closed: true, windowClosed };
}

async function windowIsGone(api, windowId) {
  if (!api.windows || typeof api.windows.get !== "function") return false;
  try {
    await api.windows.get(windowId);
    return false;
  } catch {
    return true;
  }
}

async function closeWindowIfOnlyOurs(api, windowId) {
  if (!api.windows || typeof api.windows.remove !== "function") return false;
  if (typeof api.tabs.query !== "function") return false;
  // Never close a window this module did not create or adopt. A group title
  // that merely matches ours is not proof of ownership: the window could be
  // the user's (or another install's).
  if (!trackedWindowIds.has(windowId)) return false;

  let remaining;
  try {
    remaining = await api.tabs.query({ windowId });
  } catch {
    // Removing the last tab can close the window before we look: that is the
    // outcome we wanted, but only report it when the window is really gone.
    return windowIsGone(api, windowId);
  }
  if (!Array.isArray(remaining)) return false;
  for (const tab of remaining) {
    if (!(await isOwnedTab(api, tab))) return false;
  }

  try {
    await api.windows.remove(windowId);
  } catch {
    // The window may already be gone (removing the last tab closes it).
    return windowIsGone(api, windowId);
  }
  trackedWindowIds.delete(windowId);
  return true;
}
