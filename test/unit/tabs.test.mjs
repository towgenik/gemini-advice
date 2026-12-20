/**
 * Unit tests for extension/lib/tabs.js.
 *
 * Zero dependencies, no browser. The browser API is an in-memory fake that
 * records every call, and the module is re-imported with a cache-busting query
 * per test so its service-worker ownership hints never leak between cases.
 *
 * Run: node --test test/unit/tabs.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

let caseId = 0;

/** Import a fresh module instance (fresh in-memory ownership state). */
function freshTabs() {
  caseId += 1;
  return import(`../../extension/lib/tabs.js?case=${caseId}`);
}

function codeIs(TabsErrorClass, code) {
  return (error) => error instanceof TabsErrorClass && error.code === code;
}

async function rejectsCode(promise, TabsErrorClass, code) {
  await assert.rejects(promise, codeIs(TabsErrorClass, code));
}

/* -------------------------------------------------------------------------- */
/* Fake browser API                                                           */
/* -------------------------------------------------------------------------- */

/**
 * In-memory tabs/windows/tabGroups API.
 *
 * `failNext(op)` queues one rejection for the next call of that operation, so
 * fallback and retry paths can be exercised deterministically.
 */
function createFakeBrowser(options = {}) {
  const nextIds = {
    tab: options.nextTabId ?? 100,
    window: options.nextWindowId ?? 1,
    group: options.nextGroupId ?? 10,
  };
  const tabs = new Map();
  const windows = new Map();
  const groups = new Map();
  const calls = [];
  const failures = new Map();
  const autoCloseWindow = options.autoCloseWindow === true;

  const clone = (value) => (value === undefined ? undefined : structuredClone(value));
  const record = (op, args) => calls.push({ op, args });

  function bump(kind, id) {
    if (Number.isInteger(id) && id >= nextIds[kind]) nextIds[kind] = id + 1;
  }

  function failNext(op, error = new Error(`${op} failed`)) {
    const queue = failures.get(op) ?? [];
    queue.push(error instanceof Error ? error : new Error(String(error)));
    failures.set(op, queue);
  }

  function maybeFail(op) {
    const queue = failures.get(op);
    if (queue && queue.length > 0) throw queue.shift();
  }

  function requireTab(id) {
    const tab = tabs.get(id);
    if (!tab) throw new Error(`No tab with id: ${id}`);
    return tab;
  }

  function requireWindow(id) {
    const win = windows.get(id);
    if (!win) throw new Error(`No window with id: ${id}`);
    return win;
  }

  function requireGroup(id) {
    const group = groups.get(id);
    if (!group) throw new Error(`No group with id: ${id}`);
    return group;
  }

  function addWindow(init = {}) {
    const id = init.id ?? nextIds.window++;
    bump('window', id);
    const win = { id, focused: init.focused === true, type: init.type ?? 'normal' };
    windows.set(id, win);
    return win;
  }

  function addTab(init = {}) {
    const id = init.id ?? nextIds.tab++;
    bump('tab', id);
    let windowId = init.windowId;
    if (windowId === undefined) windowId = [...windows.keys()][0] ?? addWindow().id;
    if (!windows.has(windowId)) addWindow({ id: windowId });
    const tab = {
      id,
      windowId,
      index: tabs.size,
      url: init.url ?? 'about:blank',
      title: init.title ?? '',
      active: init.active === true,
      pinned: init.pinned === true,
      muted: init.muted === true,
      mutedInfo: init.mutedInfo ?? { muted: init.muted === true },
      autoDiscardable: init.autoDiscardable ?? true,
      groupId: init.groupId ?? -1,
      discarded: init.discarded === true,
    };
    if (init.frozen !== undefined) tab.frozen = init.frozen;
    tabs.set(id, tab);
    return tab;
  }

  function addGroup(init = {}) {
    const id = init.id ?? nextIds.group++;
    bump('group', id);
    const group = {
      id,
      title: init.title ?? '',
      color: init.color ?? 'grey',
      collapsed: init.collapsed === true,
      windowId: init.windowId ?? [...windows.keys()][0] ?? addWindow().id,
    };
    groups.set(id, group);
    return group;
  }

  const tabsApi = {
    async get(tabId) {
      record('tabs.get', { tabId });
      maybeFail('tabs.get');
      return clone(requireTab(tabId));
    },
    async query(queryInfo = {}) {
      record('tabs.query', clone(queryInfo));
      maybeFail('tabs.query');
      if (queryInfo.windowId !== undefined) requireWindow(queryInfo.windowId);
      const found = [...tabs.values()].filter((tab) => {
        if (queryInfo.windowId !== undefined && tab.windowId !== queryInfo.windowId) return false;
        if (queryInfo.groupId !== undefined && tab.groupId !== queryInfo.groupId) return false;
        if (queryInfo.active !== undefined && tab.active !== queryInfo.active) return false;
        return true;
      });
      return found.map(clone);
    },
    async update(tabId, patch) {
      record('tabs.update', { tabId, patch: clone(patch) });
      maybeFail('tabs.update');
      const tab = requireTab(tabId);
      Object.assign(tab, patch);
      // Mirror Chromium: pinning a grouped tab removes it from its group, and
      // grouping a pinned tab unpins it (they cannot hold together).
      if (patch.pinned === true) tab.groupId = -1;
      if (patch.muted !== undefined) tab.mutedInfo = { muted: patch.muted };
      return clone(tab);
    },
    async create(props = {}) {
      record('tabs.create', clone(props));
      maybeFail('tabs.create');
      let windowId = props.windowId;
      if (windowId === undefined) {
        windowId =
          [...windows.values()].find((win) => win.focused)?.id ?? [...windows.keys()][0];
        if (windowId === undefined) windowId = addWindow({ focused: true }).id;
      } else {
        requireWindow(windowId);
      }
      return clone(addTab({ windowId, url: props.url, active: props.active === true }));
    },
    async group(groupInfo = {}) {
      record('tabs.group', clone(groupInfo));
      maybeFail('tabs.group');
      const tabIds = groupInfo.tabIds ?? [];
      const first = requireTab(tabIds[0]);
      const windowId = groupInfo.createProperties?.windowId ?? first.windowId;
      requireWindow(windowId);
      for (const tabId of tabIds) {
        if (requireTab(tabId).windowId !== windowId) {
          throw new Error('tabs must be in the same window');
        }
      }
      let groupId = groupInfo.groupId;
      if (Number.isInteger(groupId) && groupId >= 0) {
        if (requireGroup(groupId).windowId !== windowId) {
          throw new Error('group must be in the same window');
        }
      } else {
        groupId = addGroup({ windowId }).id;
      }
      for (const tabId of tabIds) {
        const tab = requireTab(tabId);
        tab.groupId = groupId;
        // Mirror Chromium: grouping a tab unpins it.
        tab.pinned = false;
      }
      return groupId;
    },
    async remove(tabId) {
      record('tabs.remove', { tabId });
      maybeFail('tabs.remove');
      const tab = requireTab(tabId);
      tabs.delete(tabId);
      if (autoCloseWindow) {
        const remaining = [...tabs.values()].filter((entry) => entry.windowId === tab.windowId);
        if (remaining.length === 0) windows.delete(tab.windowId);
      }
    },
  };

  const windowsApi = {
    async create(props = {}) {
      record('windows.create', clone(props));
      maybeFail('windows.create');
      const win = addWindow({ focused: props.focused === true, type: props.type });
      const createdTabs = [];
      if (typeof props.url === 'string') {
        createdTabs.push(addTab({ windowId: win.id, url: props.url, active: true }));
      }
      return { ...clone(win), tabs: createdTabs.map(clone) };
    },
    async get(windowId) {
      record('windows.get', { windowId });
      maybeFail('windows.get');
      return clone(requireWindow(windowId));
    },
    async remove(windowId) {
      record('windows.remove', { windowId });
      maybeFail('windows.remove');
      requireWindow(windowId);
      for (const tab of [...tabs.values()]) {
        if (tab.windowId === windowId) tabs.delete(tab.id);
      }
      windows.delete(windowId);
    },
    async update(windowId, patch) {
      record('windows.update', { windowId, patch: clone(patch) });
      maybeFail('windows.update');
      return clone(Object.assign(requireWindow(windowId), patch));
    },
  };

  const groupsApi = {
    async get(groupId) {
      record('tabGroups.get', { groupId });
      maybeFail('tabGroups.get');
      return clone(requireGroup(groupId));
    },
    async query(queryInfo = {}) {
      record('tabGroups.query', clone(queryInfo));
      maybeFail('tabGroups.query');
      return [...groups.values()]
        .filter((group) => queryInfo.title === undefined || group.title === queryInfo.title)
        .map(clone);
    },
    async update(groupId, patch) {
      record('tabGroups.update', { groupId, patch: clone(patch) });
      maybeFail('tabGroups.update');
      return clone(Object.assign(requireGroup(groupId), patch));
    },
  };

  const callsOf = (op) => calls.filter((call) => call.op === op);

  return {
    api: { tabs: tabsApi, windows: windowsApi, tabGroups: groupsApi },
    tabs,
    windows,
    groups,
    calls,
    addTab,
    addWindow,
    addGroup,
    failNext,
    clearCalls() {
      calls.length = 0;
    },
    callsOf,
    countOf(op) {
      return callsOf(op).length;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Constants and error type                                                   */
/* -------------------------------------------------------------------------- */

test('defines the dedicated group identity and error codes', async () => {
  const mod = await freshTabs();
  assert.equal(mod.TAB_GROUP_TITLE, 'gemini-advice');
  assert.equal(mod.TAB_GROUP_COLOR, 'purple');
  assert.equal(mod.GEMINI_APP_URL, 'https://gemini.google.com/app');
  assert.ok(Object.isFrozen(mod.TABS_ERROR_CODES));
  for (const code of [
    'api_missing',
    'api_failed',
    'invalid_url',
    'invalid_tab',
    'invalid_group',
    'invalid_window',
    'tab_missing',
    'tab_not_owned',
  ]) {
    assert.ok(mod.TABS_ERROR_CODES.includes(code), code);
  }
});

test('TabsError keeps known codes, collapses unknown ones and fills a default message', async () => {
  const { TabsError } = await freshTabs();

  const known = new TabsError('tab_missing');
  assert.equal(known.name, 'TabsError');
  assert.equal(known.code, 'tab_missing');
  assert.equal(known.message, 'tab_missing: tab operation failed');
  assert.equal('detail' in known, false);

  const custom = new TabsError('not_a_code', 'boom', { tabId: 3 });
  assert.equal(custom.code, 'api_failed');
  assert.equal(custom.message, 'boom');
  assert.deepEqual(custom.detail, { tabId: 3 });

  const empty = new TabsError(undefined);
  assert.equal(empty.code, 'api_failed');
  assert.equal(empty.message, 'api_failed: tab operation failed');
});

/* -------------------------------------------------------------------------- */
/* URL and configuration predicates                                          */
/* -------------------------------------------------------------------------- */

test('isGeminiUrl accepts only credential-free https Gemini URLs', async () => {
  const { isGeminiUrl, GEMINI_APP_URL } = await freshTabs();

  for (const url of [
    GEMINI_APP_URL,
    'https://gemini.google.com/',
    'https://gemini.google.com/app/conv-1?x=1#frag',
  ]) {
    assert.equal(isGeminiUrl(url), true, url);
  }

  for (const url of [
    'http://gemini.google.com/app',
    'https://gemini.google.com.evil.example/app',
    'https://evil.example/?next=gemini.google.com',
    'https://user:pass@gemini.google.com/app',
    'https://user@gemini.google.com/app',
    'https://gemini.google.com:8443/app',
    'https://gemini.google.com./app',
    'javascript:alert(1)',
    'file:///etc/passwd',
    '',
    'not a url',
    null,
    42,
    {},
    `https://gemini.google.com/${'a'.repeat(4096)}`,
  ]) {
    assert.equal(isGeminiUrl(url), false, String(url));
  }
});

test('isPinnedConfig requires muted and non-discardable, not pinned', async () => {
  const { isPinnedConfig } = await freshTabs();

  assert.equal(isPinnedConfig({ mutedInfo: { muted: true }, autoDiscardable: false }), true);
  assert.equal(isPinnedConfig({ muted: true, autoDiscardable: false }), true);
  assert.equal(
    isPinnedConfig({ pinned: true, mutedInfo: { muted: true }, autoDiscardable: false }),
    true,
  );
  assert.equal(isPinnedConfig({ pinned: false, muted: true, autoDiscardable: false }), true);

  assert.equal(isPinnedConfig({ pinned: true, muted: false, autoDiscardable: false }), false);
  assert.equal(isPinnedConfig({ pinned: true, mutedInfo: { muted: true }, autoDiscardable: true }), false);
  assert.equal(isPinnedConfig({ pinned: true, mutedInfo: { muted: true } }), false);
  assert.equal(isPinnedConfig(null), false);
  assert.equal(isPinnedConfig('tab'), false);
});

/* -------------------------------------------------------------------------- */
/* API resolution                                                            */
/* -------------------------------------------------------------------------- */

test('requires a tabs API with get and query', async () => {
  const mod = await freshTabs();

  await rejectsCode(mod.getOwnedTabs({ api: {} }), mod.TabsError, 'api_missing');
  await rejectsCode(mod.getOwnedTabs({ api: { tabs: { get() {} } } }), mod.TabsError, 'api_missing');
  await rejectsCode(mod.getOwnedTabs({ api: { tabs: { query() {} } } }), mod.TabsError, 'api_missing');
});

test('falls back to browser then chrome globals when no api is injected', async () => {
  const mod = await freshTabs();
  const browserFake = createFakeBrowser();
  browserFake.addTab({ id: 1, windowId: 1, url: mod.GEMINI_APP_URL });
  const chromeFake = createFakeBrowser();
  chromeFake.addTab({ id: 2, windowId: 1, url: mod.GEMINI_APP_URL });

  const saved = {
    browser: { had: 'browser' in globalThis, value: globalThis.browser },
    chrome: { had: 'chrome' in globalThis, value: globalThis.chrome },
  };
  try {
    globalThis.browser = browserFake.api;
    globalThis.chrome = chromeFake.api;
    assert.equal(await mod.findOwnedTab({ tabId: 1 }), null);
    assert.equal(browserFake.countOf('tabs.get'), 1);
    assert.equal(chromeFake.countOf('tabs.get'), 0);

    delete globalThis.browser;
    assert.equal(await mod.findOwnedTab({ tabId: 2 }), null);
    assert.equal(chromeFake.countOf('tabs.get'), 1);

    // An explicit api wins over the globals.
    assert.equal(await mod.findOwnedTab({ api: browserFake.api, tabId: 1 }), null);
    assert.equal(browserFake.countOf('tabs.get'), 2);
  } finally {
    if (saved.browser.had) globalThis.browser = saved.browser.value;
    else delete globalThis.browser;
    if (saved.chrome.had) globalThis.chrome = saved.chrome.value;
    else delete globalThis.chrome;
  }
});

/* -------------------------------------------------------------------------- */
/* Ownership                                                                 */
/* -------------------------------------------------------------------------- */

test('findOwnedTab never adopts a user tab', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const win = fake.addWindow({ focused: true });
  const userTab = fake.addTab({ id: 1, windowId: win.id, url: mod.GEMINI_APP_URL, active: true });

  assert.equal(await mod.findOwnedTab({ api: fake.api, tabId: userTab.id }), null);
  assert.deepEqual(await mod.getOwnedTabs({ api: fake.api }), []);

  const result = await mod.ensureGeminiTab({ api: fake.api, tabId: userTab.id });
  assert.equal(result.created, true);
  assert.notEqual(result.tab.id, userTab.id);
  assert.equal(
    fake.callsOf('tabs.update').some((call) => call.args.tabId === userTab.id),
    false,
    'the user tab is never configured',
  );
});

test('findOwnedTab ignores groups that are not ours', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const win = fake.addWindow();
  const group = fake.addGroup({ id: 5, title: 'Work', color: 'blue', windowId: win.id });
  fake.addTab({ id: 2, windowId: win.id, url: mod.GEMINI_APP_URL, groupId: group.id });

  assert.equal(await mod.findOwnedTab({ api: fake.api, tabId: 2 }), null);
  assert.equal(await mod.findOwnedTab({ api: fake.api, groupId: 5 }), null);
  assert.deepEqual(await mod.getOwnedTabs({ api: fake.api }), []);
});

test('findOwnedTab ranks pinned over active over the lowest id and requires a Gemini URL', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const win = fake.addWindow();
  const group = fake.addGroup({ id: 7, title: 'gemini-advice', windowId: win.id });
  fake.addTab({ id: 20, windowId: win.id, url: mod.GEMINI_APP_URL, groupId: group.id });
  fake.addTab({ id: 21, windowId: win.id, url: mod.GEMINI_APP_URL, groupId: group.id, active: true });
  fake.addTab({ id: 22, windowId: win.id, url: mod.GEMINI_APP_URL, groupId: group.id, pinned: true });

  assert.equal((await mod.findOwnedTab({ api: fake.api, groupId: 7 })).id, 22);
  fake.tabs.get(22).pinned = false;
  assert.equal((await mod.findOwnedTab({ api: fake.api, groupId: 7 })).id, 21);
  fake.tabs.get(21).active = false;
  assert.equal((await mod.findOwnedTab({ api: fake.api, groupId: 7 })).id, 20);

  for (const tab of fake.tabs.values()) tab.url = 'https://accounts.google.com/signin';
  assert.equal(await mod.findOwnedTab({ api: fake.api, groupId: 7 }), null);

  // getTabState deliberately reports an owned tab on a non-Gemini page.
  const state = await mod.getTabState({ api: fake.api, groupId: 7 });
  assert.equal(state.exists, true);
  assert.equal(state.url, 'https://accounts.google.com/signin');
  assert.equal(state.pinned, false);
});

test('findOwnedTab validates tab and group ids', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();

  await rejectsCode(mod.findOwnedTab({ api: fake.api, tabId: -1 }), mod.TabsError, 'invalid_tab');
  await rejectsCode(mod.findOwnedTab({ api: fake.api, tabId: 1.5 }), mod.TabsError, 'invalid_tab');
  await rejectsCode(mod.findOwnedTab({ api: fake.api, groupId: -2 }), mod.TabsError, 'invalid_group');
  await rejectsCode(mod.findOwnedTab({ api: fake.api, groupId: 'x' }), mod.TabsError, 'invalid_group');

  // -1 is Chrome's "no group" marker, not an invalid group.
  assert.equal(await mod.findOwnedTab({ api: fake.api, groupId: -1 }), null);
});

test('getOwnedTabs merges tracked ids with our groups, sorts, and forgets stale ids', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const winA = fake.addWindow({ id: 2, focused: false });
  const groupA = fake.addGroup({ id: 3, title: 'gemini-advice', windowId: winA.id });
  fake.addTab({ id: 9, windowId: winA.id, url: mod.GEMINI_APP_URL, groupId: groupA.id });
  fake.addTab({ id: 5, windowId: winA.id, url: mod.GEMINI_APP_URL, groupId: groupA.id });
  const winB = fake.addWindow({ id: 1, focused: false });
  const groupB = fake.addGroup({ id: 4, title: 'gemini-advice', windowId: winB.id });
  fake.addTab({ id: 7, windowId: winB.id, url: mod.GEMINI_APP_URL, groupId: groupB.id });

  const ids = async () => (await mod.getOwnedTabs({ api: fake.api })).map((tab) => tab.id);
  assert.deepEqual(await ids(), [7, 5, 9]);

  // Tracking a tab that is already found through our group must not duplicate it.
  await mod.ensureGeminiTab({ api: fake.api, groupId: 4 });
  assert.deepEqual(await ids(), [7, 5, 9]);

  // A tracked tab that disappeared is dropped from tracking for good.
  fake.tabs.delete(7);
  assert.deepEqual(await ids(), [5, 9]);
  fake.addTab({ id: 7, windowId: winB.id, url: mod.GEMINI_APP_URL });
  assert.deepEqual(await ids(), [5, 9]);
});

test('getOwnedTabs never queries every tab', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const win = fake.addWindow();
  fake.addTab({ windowId: win.id, url: mod.GEMINI_APP_URL });
  fake.addGroup({ title: 'gemini-advice', windowId: win.id });

  await mod.getOwnedTabs({ api: fake.api });

  for (const call of fake.callsOf('tabs.query')) {
    assert.ok(
      'groupId' in call.args || 'windowId' in call.args,
      `unexpected broad query: ${JSON.stringify(call.args)}`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* getTabState                                                               */
/* -------------------------------------------------------------------------- */

test('getTabState reports a normalized snapshot of an owned tab', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const win = fake.addWindow({ id: 3, focused: false });
  const group = fake.addGroup({ id: 8, title: 'gemini-advice', windowId: win.id });
  fake.addTab({
    id: 11,
    windowId: win.id,
    url: mod.GEMINI_APP_URL,
    title: 'x'.repeat(600),
    groupId: group.id,
    pinned: true,
    mutedInfo: { muted: true },
    discarded: true,
    frozen: true,
  });

  assert.deepEqual(await mod.getTabState({ api: fake.api, groupId: 8 }), {
    exists: true,
    url: mod.GEMINI_APP_URL,
    title: 'x'.repeat(512),
    groupId: 8,
    windowId: 3,
    active: false,
    pinned: true,
    muted: true,
    discarded: true,
    frozen: true,
  });

  const odd = fake.addTab({ id: 12, windowId: win.id, groupId: group.id });
  odd.title = 42;
  odd.url = null;
  odd.windowId = 'x';
  odd.mutedInfo = { muted: false };
  odd.muted = true;
  odd.frozen = 'yes';
  assert.deepEqual(await mod.getTabState({ api: fake.api, tabId: 12 }), {
    exists: true,
    url: null,
    title: null,
    groupId: 8,
    windowId: null,
    active: false,
    pinned: false,
    muted: false,
    discarded: false,
    frozen: null,
  });

  odd.mutedInfo = undefined;
  assert.equal((await mod.getTabState({ api: fake.api, tabId: 12 })).muted, true);
});

test('getTabState reports exists false with null fields for unknown tabs', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const win = fake.addWindow();
  const userTab = fake.addTab({ windowId: win.id, url: mod.GEMINI_APP_URL });

  const empty = {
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
  assert.deepEqual(await mod.getTabState({ api: fake.api }), empty);
  assert.deepEqual(await mod.getTabState({ api: fake.api, tabId: userTab.id }), empty);
  assert.deepEqual(await mod.getTabState({ api: fake.api, groupId: 99 }), empty);
});

/* -------------------------------------------------------------------------- */
/* ensureGeminiTab - creation                                                */
/* -------------------------------------------------------------------------- */

test('ensureGeminiTab creates an unfocused window with a configured grouped tab', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();

  const result = await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(result.created, true);
  assert.equal(result.windowId, 1);
  assert.equal(result.groupId, 10);
  assert.equal(result.tab.windowId, 1);
  assert.equal(result.tab.groupId, 10);
  assert.equal(result.tab.active, true);
  assert.equal(result.tab.pinned, false, 'grouped tabs are never pinned');
  assert.equal(result.tab.mutedInfo.muted, true);
  assert.equal(result.tab.autoDiscardable, false);

  assert.deepEqual(fake.callsOf('windows.create')[0].args, {
    url: mod.GEMINI_APP_URL,
    focused: false,
    type: 'normal',
  });
  assert.equal(fake.windows.get(1).focused, false);
  // The window's only tab is already active, so no activation is requested.
  assert.deepEqual(fake.callsOf('tabs.update')[0].args.patch, {
    muted: true,
    autoDiscardable: false,
  });
  assert.equal(
    fake.callsOf('tabs.update').some((call) => 'pinned' in call.args.patch),
    false,
    'a grouped tab must not be pinned (pinning would ungroup it)',
  );
  assert.deepEqual(fake.callsOf('tabs.group')[0].args, {
    tabIds: [100],
    createProperties: { windowId: 1 },
  });
  assert.deepEqual(fake.callsOf('tabGroups.update')[0].args, {
    groupId: 10,
    patch: { title: 'gemini-advice', color: 'purple', collapsed: false },
  });
  assert.equal(fake.countOf('windows.update'), 0, 'the dedicated window is never focused');
});

test('ensureGeminiTab validates the requested URL before touching windows', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();

  for (const url of [
    'https://evil.example/',
    'http://gemini.google.com/app',
    'https://gemini.google.com:8443/app',
    'https://user@gemini.google.com/app',
    '',
  ]) {
    await rejectsCode(mod.ensureGeminiTab({ api: fake.api, url }), mod.TabsError, 'invalid_url');
  }
  assert.equal(fake.countOf('windows.create'), 0);
  assert.equal(fake.countOf('tabs.create'), 0);

  const conv = 'https://gemini.google.com/app/conv-1';
  await mod.ensureGeminiTab({ api: fake.api, url: mod.GEMINI_APP_URL, conversationUrl: conv });
  assert.equal(fake.callsOf('windows.create')[0].args.url, conv);
});

test('ensureGeminiTab reuses the tracked tab instead of opening another window', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const first = await mod.ensureGeminiTab({ api: fake.api });
  fake.clearCalls();

  const second = await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(second.created, false);
  assert.equal(second.tab.id, first.tab.id);
  assert.equal(second.windowId, first.windowId);
  assert.equal(second.groupId, first.groupId);
  assert.equal(fake.countOf('windows.create'), 0);
  assert.equal(fake.countOf('tabs.update'), 0, 'an already configured tab is not patched');
  assert.equal(fake.countOf('tabs.group'), 0, 'an already grouped tab is not regrouped or unpinned');
  assert.equal(fake.countOf('windows.update'), 0);
  assert.equal(second.tab.groupId, 10);
  assert.equal(second.tab.pinned, false);
});

test('ensureGeminiTab reuses a tab from our titled group even when untracked', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const win = fake.addWindow({ id: 2, focused: false });
  const group = fake.addGroup({ id: 3, title: 'gemini-advice', windowId: win.id });
  fake.addTab({ id: 7, windowId: win.id, url: mod.GEMINI_APP_URL, groupId: group.id });

  const result = await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(result.created, false);
  assert.equal(result.tab.id, 7);
  assert.equal(result.groupId, 3);
  assert.equal(fake.countOf('windows.create'), 0);
  assert.equal(fake.callsOf('tabs.update')[0].args.patch.active, true);
});

test('ensureGeminiTab refuses to reuse an owned tab that left the Gemini origin', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const first = await mod.ensureGeminiTab({ api: fake.api });
  fake.tabs.get(first.tab.id).url = 'https://accounts.google.com/signin';
  fake.clearCalls();

  const second = await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(second.created, true);
  assert.notEqual(second.tab.id, first.tab.id);
  assert.equal(fake.callsOf('tabs.update').some((call) => call.args.tabId === first.tab.id), false);

  // The old tab is still owned (tracked), so the state snapshot still sees it.
  const state = await mod.getTabState({ api: fake.api, tabId: first.tab.id });
  assert.equal(state.exists, true);
  assert.equal(state.url, 'https://accounts.google.com/signin');
});

test('ensureGeminiTab returns null ids without creating when createIfMissing is false', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const win = fake.addWindow();
  const userTab = fake.addTab({ windowId: win.id, url: mod.GEMINI_APP_URL });

  const result = await mod.ensureGeminiTab({
    api: fake.api,
    tabId: userTab.id,
    createIfMissing: false,
  });

  assert.deepEqual(result, { tab: null, windowId: null, groupId: null, created: false });
  assert.equal(fake.countOf('windows.create'), 0);
  assert.equal(fake.countOf('tabs.update'), 0);
});

test('ensureGeminiTab retries window creation without the URL', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  fake.failNext('windows.create', new Error('url rejected'));

  const result = await mod.ensureGeminiTab({ api: fake.api });

  const creates = fake.callsOf('windows.create');
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[0].args, {
    url: mod.GEMINI_APP_URL,
    focused: false,
    type: 'normal',
  });
  assert.deepEqual(creates[1].args, { focused: false, type: 'normal' });
  assert.deepEqual(fake.callsOf('tabs.create')[0].args, {
    windowId: 1,
    url: mod.GEMINI_APP_URL,
    active: true,
  });
  assert.equal(result.created, true);
  assert.equal(result.windowId, 1);
});

test('ensureGeminiTab removes the window and throws when no tab can be obtained', async () => {
  const mod = await freshTabs();

  // No tabs.create at all -> api_missing after the empty window is removed.
  const fake = createFakeBrowser();
  fake.failNext('windows.create');
  const { tabs, windows, tabGroups } = fake.api;
  const noCreate = {
    tabs: {
      get: tabs.get,
      query: tabs.query,
      update: tabs.update,
      group: tabs.group,
      remove: tabs.remove,
    },
    windows,
    tabGroups,
  };
  await rejectsCode(mod.ensureGeminiTab({ api: noCreate }), mod.TabsError, 'api_missing');
  assert.deepEqual(fake.callsOf('windows.remove')[0].args, { windowId: 1 });

  // tabs.create resolves to nothing -> api_failed.
  const fakeB = createFakeBrowser();
  fakeB.failNext('windows.create');
  fakeB.api.tabs.create = async () => null;
  await rejectsCode(mod.ensureGeminiTab({ api: fakeB.api }), mod.TabsError, 'api_failed');
  assert.equal(fakeB.countOf('windows.remove'), 1);
});

test('ensureGeminiTab falls back to an inactive tab when no window can be created', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const userWin = fake.addWindow({ id: 1, focused: true });
  fake.addTab({ id: 1, windowId: userWin.id, url: 'https://example.com/', active: true });
  fake.failNext('windows.create');
  fake.failNext('windows.create');

  const result = await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(fake.countOf('windows.create'), 2);
  assert.deepEqual(fake.callsOf('tabs.create')[0].args, {
    url: mod.GEMINI_APP_URL,
    active: false,
  });
  assert.equal(result.created, true);
  assert.equal(result.windowId, 1);
  assert.equal(fake.countOf('windows.update'), 0);
});

test('fallback tab is never activated in the user window', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const userWin = fake.addWindow({ id: 1, focused: true });
  fake.addTab({ id: 1, windowId: userWin.id, url: 'https://example.com/', active: true });
  fake.failNext('windows.create');
  fake.failNext('windows.create');

  await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(
    fake.callsOf('tabs.update')[0].args.patch.active,
    undefined,
    'a tab in a window we do not own must never be activated',
  );
});

/* -------------------------------------------------------------------------- */
/* ensureGeminiTab - configuration                                          */
/* -------------------------------------------------------------------------- */

test('ensureGeminiTab never activates a tab in a focused or foreign window', async () => {
  const mod = await freshTabs();

  // Focused window: even a fully-owned window must not be activated.
  const focused = createFakeBrowser();
  const focusedWin = focused.addWindow({ id: 1, focused: true });
  const focusedGroup = focused.addGroup({
    id: 3,
    title: 'gemini-advice',
    windowId: focusedWin.id,
  });
  focused.addTab({
    id: 5,
    windowId: focusedWin.id,
    url: mod.GEMINI_APP_URL,
    groupId: focusedGroup.id,
    pinned: true,
    muted: true,
    autoDiscardable: false,
    active: false,
  });
  const focusedResult = await mod.ensureGeminiTab({ api: focused.api, groupId: 3 });
  assert.equal(focusedResult.created, false);
  assert.equal(focusedResult.tab.active, false);
  assert.equal(focused.countOf('tabs.update'), 0);
  assert.equal(focused.countOf('windows.update'), 0);

  // Foreign window: a user tab shares the window, so the window is not ours.
  const foreign = createFakeBrowser();
  const foreignWin = foreign.addWindow({ id: 2, focused: false });
  const foreignGroup = foreign.addGroup({
    id: 4,
    title: 'gemini-advice',
    windowId: foreignWin.id,
  });
  foreign.addTab({
    id: 6,
    windowId: foreignWin.id,
    url: mod.GEMINI_APP_URL,
    groupId: foreignGroup.id,
    pinned: true,
    muted: true,
    autoDiscardable: false,
    active: false,
  });
  foreign.addTab({ id: 7, windowId: foreignWin.id, url: 'https://example.com/' });
  const foreignResult = await mod.ensureGeminiTab({ api: foreign.api, groupId: 4 });
  assert.equal(foreignResult.created, false);
  assert.equal(foreignResult.tab.active, false);
  assert.equal(foreign.countOf('tabs.update'), 0);
  assert.equal(foreign.countOf('windows.update'), 0);
});

test('ensureGeminiTab retries tabs.update without autoDiscardable', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const first = await mod.ensureGeminiTab({ api: fake.api });
  fake.tabs.get(first.tab.id).muted = false;
  fake.tabs.get(first.tab.id).mutedInfo = { muted: false };
  fake.tabs.get(first.tab.id).autoDiscardable = true;

  const realUpdate = fake.api.tabs.update;
  const patches = [];
  fake.api.tabs.update = async (tabId, patch) => {
    patches.push({ ...patch });
    if ('autoDiscardable' in patch) throw new Error('autoDiscardable unsupported');
    return realUpdate(tabId, patch);
  };

  const result = await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(result.created, false);
  assert.equal(patches.length, 2);
  assert.deepEqual(patches[0], { muted: true, autoDiscardable: false });
  assert.deepEqual(patches[1], { muted: true });
  assert.equal(result.tab.pinned, false);
  assert.equal(result.tab.groupId, 10);
});

test('ensureGeminiTab treats a rejected autoDiscardable-only update as done', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const first = await mod.ensureGeminiTab({ api: fake.api });
  fake.tabs.get(first.tab.id).autoDiscardable = true;

  const patches = [];
  fake.api.tabs.update = async (tabId, patch) => {
    patches.push({ ...patch });
    throw new Error('autoDiscardable unsupported');
  };

  const result = await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(result.created, false);
  assert.deepEqual(patches, [{ autoDiscardable: false }]);
  assert.equal(result.tab.autoDiscardable, true, 'the unsupported property is simply left alone');
});

test('ensureGeminiTab surfaces api_failed when the tabs.update retry also fails', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const first = await mod.ensureGeminiTab({ api: fake.api });
  fake.tabs.get(first.tab.id).muted = false;
  fake.tabs.get(first.tab.id).mutedInfo = { muted: false };
  fake.tabs.get(first.tab.id).autoDiscardable = true;

  fake.api.tabs.update = async () => {
    throw new Error('always broken');
  };

  await rejectsCode(mod.ensureGeminiTab({ api: fake.api }), mod.TabsError, 'api_failed');
});

test('ensureGeminiTab tolerates a missing tabGroups API', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const api = { tabs: fake.api.tabs, windows: fake.api.windows };

  const result = await mod.ensureGeminiTab({ api });

  assert.equal(result.created, true);
  assert.equal(result.groupId, null);
  assert.equal(result.tab.pinned, true, 'with no tabGroups API, pinning is the fallback');
  assert.equal(fake.countOf('tabs.group'), 0);
  assert.deepEqual(fake.callsOf('tabs.update')[0].args.patch, {
    pinned: true,
    muted: true,
    autoDiscardable: false,
  });
  assert.equal(fake.tabs.get(result.tab.id).groupId, -1);

  const state = await mod.getTabState({ api, tabId: result.tab.id });
  assert.equal(state.exists, true);
  assert.equal(state.groupId, null);

  const reused = await mod.ensureGeminiTab({ api });
  assert.equal(reused.created, false);
  assert.equal(reused.tab.id, result.tab.id);
});

test('ensureGeminiTab tolerates group creation and rename failures', async () => {
  const mod = await freshTabs();

  // tabs.group fails with createProperties, then again without them.
  const fake = createFakeBrowser();
  fake.failNext('tabs.group');
  fake.failNext('tabs.group');
  const result = await mod.ensureGeminiTab({ api: fake.api });
  assert.equal(result.groupId, null);
  assert.equal(result.tab.pinned, true, 'grouping failure falls back to pinning');
  const groupCalls = fake.callsOf('tabs.group');
  assert.equal(groupCalls.length, 2);
  assert.deepEqual(groupCalls[0].args, { tabIds: [100], createProperties: { windowId: 1 } });
  assert.deepEqual(groupCalls[1].args, { tabIds: [100] });

  // Renaming fails: the created group id is still reported and tracked.
  const fakeB = createFakeBrowser();
  fakeB.failNext('tabGroups.update');
  const resultB = await mod.ensureGeminiTab({ api: fakeB.api });
  assert.equal(resultB.groupId, 10);
  assert.equal(resultB.tab.pinned, false, 'a grouped tab is not pinned');
  assert.equal(fakeB.tabs.get(100).groupId, 10);
  const reusedB = await mod.ensureGeminiTab({ api: fakeB.api });
  assert.equal(reusedB.groupId, 10);
});

test('ensureGeminiTab leaves a tab in a foreign group alone', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const first = await mod.ensureGeminiTab({ api: fake.api });
  const foreign = fake.addGroup({ id: 77, title: 'Work', windowId: first.windowId });
  fake.tabs.get(first.tab.id).groupId = foreign.id;
  fake.clearCalls();

  const result = await mod.ensureGeminiTab({ api: fake.api });

  assert.equal(result.created, false);
  assert.equal(result.tab.id, first.tab.id);
  assert.equal(result.groupId, null);
  assert.equal(fake.countOf('tabs.group'), 0);
  assert.equal(fake.tabs.get(first.tab.id).groupId, foreign.id);
  assert.equal(fake.tabs.get(first.tab.id).pinned, false);
  assert.equal(
    fake.callsOf('tabs.update').some((call) => 'pinned' in call.args.patch),
    false,
  );
});

test('ensureGeminiTab surfaces typed errors for missing or failing tabs.update', async () => {
  const mod = await freshTabs();

  const fake = createFakeBrowser();
  const win = fake.addWindow();
  const group = fake.addGroup({ id: 3, title: 'gemini-advice', windowId: win.id });
  fake.addTab({ id: 5, windowId: win.id, url: mod.GEMINI_APP_URL, groupId: group.id });
  const noUpdate = { ...fake.api, tabs: { ...fake.api.tabs, update: undefined } };
  await rejectsCode(mod.ensureGeminiTab({ api: noUpdate, groupId: 3 }), mod.TabsError, 'api_missing');

  const failing = createFakeBrowser();
  const failingWin = failing.addWindow();
  const failingGroup = failing.addGroup({
    id: 4,
    title: 'gemini-advice',
    windowId: failingWin.id,
  });
  failing.addTab({
    id: 6,
    windowId: failingWin.id,
    url: mod.GEMINI_APP_URL,
    groupId: failingGroup.id,
    autoDiscardable: false,
  });
  failing.failNext('tabs.update', new Error('x'.repeat(1000)));
  const error = await mod
    .ensureGeminiTab({ api: failing.api, groupId: 4 })
    .then(() => null, (reason) => reason);
  assert.ok(error instanceof mod.TabsError);
  assert.equal(error.code, 'api_failed');
  assert.ok(error.message.startsWith('tabs.update failed:'));
  assert.ok(error.message.length < 400, 'the upstream reason is bounded');
});

/* -------------------------------------------------------------------------- */
/* navigateTab                                                               */
/* -------------------------------------------------------------------------- */

test('navigateTab updates an owned tab and validates its input', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  const conv = 'https://gemini.google.com/app/conv-9';
  fake.clearCalls();

  const updated = await mod.navigateTab({ api: fake.api, tabId: ensured.tab.id, url: conv });
  assert.equal(updated.url, conv);
  assert.deepEqual(fake.callsOf('tabs.update')[0].args, {
    tabId: ensured.tab.id,
    patch: { url: conv },
  });

  fake.clearCalls();
  await rejectsCode(
    mod.navigateTab({ api: fake.api, tabId: ensured.tab.id, url: 'https://evil.example/' }),
    mod.TabsError,
    'invalid_url',
  );
  await rejectsCode(
    mod.navigateTab({ api: fake.api, tabId: undefined, url: conv }),
    mod.TabsError,
    'invalid_tab',
  );
  await rejectsCode(
    mod.navigateTab({ api: fake.api, tabId: -2, url: conv }),
    mod.TabsError,
    'invalid_tab',
  );
  assert.equal(fake.countOf('tabs.update'), 0);
});

test('navigateTab surfaces typed errors for missing tabs, foreign tabs and API failures', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  const conv = 'https://gemini.google.com/app/conv-10';

  await rejectsCode(
    mod.navigateTab({ api: fake.api, tabId: 999, url: conv }),
    mod.TabsError,
    'tab_missing',
  );

  const userTab = fake.addTab({ windowId: ensured.windowId, url: mod.GEMINI_APP_URL });
  await rejectsCode(
    mod.navigateTab({ api: fake.api, tabId: userTab.id, url: conv }),
    mod.TabsError,
    'tab_not_owned',
  );

  const noUpdate = { ...fake.api, tabs: { ...fake.api.tabs, update: undefined } };
  await rejectsCode(
    mod.navigateTab({ api: noUpdate, tabId: ensured.tab.id, url: conv }),
    mod.TabsError,
    'api_missing',
  );

  fake.failNext('tabs.update', new Error('denied'));
  await rejectsCode(
    mod.navigateTab({ api: fake.api, tabId: ensured.tab.id, url: conv }),
    mod.TabsError,
    'api_failed',
  );
});

/* -------------------------------------------------------------------------- */
/* reattachConversation                                                      */
/* -------------------------------------------------------------------------- */

test('reattachConversation navigates an owned tab and reports its owned group', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  const conv = 'https://gemini.google.com/app/conv-2';

  const result = await mod.reattachConversation({
    api: fake.api,
    tabId: ensured.tab.id,
    conversationUrl: conv,
  });

  assert.equal(result.created, false);
  assert.equal(result.url, conv);
  assert.equal(result.tab.url, conv);
  assert.equal(result.groupId, ensured.groupId);
  assert.equal(result.windowId, ensured.windowId);

  await rejectsCode(
    mod.reattachConversation({ api: fake.api, conversationUrl: 'https://evil.example/' }),
    mod.TabsError,
    'invalid_url',
  );
});

test('reattachConversation creates a tab when none is owned and never adopts the user tab', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const userWin = fake.addWindow({ focused: true });
  const userTab = fake.addTab({ windowId: userWin.id, url: mod.GEMINI_APP_URL });
  const conv = 'https://gemini.google.com/app/conv-3';

  const result = await mod.reattachConversation({
    api: fake.api,
    tabId: userTab.id,
    conversationUrl: conv,
  });

  assert.equal(result.created, true);
  assert.notEqual(result.tab.id, userTab.id);
  assert.equal(result.url, conv);
  assert.equal(
    fake.callsOf('tabs.update').some((call) => call.args.tabId === userTab.id),
    false,
  );
});

test('reattachConversation drops a group that is not ours', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  const foreign = fake.addGroup({ id: 77, title: 'Work', windowId: ensured.windowId });
  fake.tabs.get(ensured.tab.id).groupId = foreign.id;
  fake.groups.delete(ensured.groupId);
  const conv = 'https://gemini.google.com/app/conv-4';

  const result = await mod.reattachConversation({
    api: fake.api,
    tabId: ensured.tab.id,
    conversationUrl: conv,
  });

  assert.equal(result.created, false);
  assert.equal(result.groupId, null);
  assert.equal(result.url, conv);
});

/* -------------------------------------------------------------------------- */
/* closeOwnTab                                                               */
/* -------------------------------------------------------------------------- */

test('closeOwnTab closes the tab and its window when only our tabs remain', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  fake.clearCalls();

  const outcome = await mod.closeOwnTab({ api: fake.api, tabId: ensured.tab.id });

  assert.deepEqual(outcome, { closed: true, windowClosed: true });
  assert.equal(fake.tabs.has(ensured.tab.id), false);
  assert.deepEqual(fake.callsOf('windows.remove')[0].args, { windowId: ensured.windowId });
  assert.equal(fake.windows.has(ensured.windowId), false);
});

test('closeOwnTab keeps a window that still holds a user tab', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  const userTab = fake.addTab({ windowId: ensured.windowId, url: 'https://example.com/' });
  fake.clearCalls();

  const outcome = await mod.closeOwnTab({ api: fake.api, tabId: ensured.tab.id });

  assert.deepEqual(outcome, { closed: true, windowClosed: false });
  assert.equal(fake.countOf('windows.remove'), 0);
  assert.equal(fake.windows.has(ensured.windowId), true);
  assert.equal(fake.tabs.has(userTab.id), true);
});

test('closeOwnTab refuses user tabs, stale windows and invalid ids', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const userWin = fake.addWindow();
  const userTab = fake.addTab({ windowId: userWin.id, url: mod.GEMINI_APP_URL });

  await rejectsCode(mod.closeOwnTab({ api: fake.api, tabId: userTab.id }), mod.TabsError, 'tab_not_owned');
  assert.equal(fake.tabs.has(userTab.id), true);

  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  await rejectsCode(
    mod.closeOwnTab({ api: fake.api, tabId: ensured.tab.id, windowId: ensured.windowId + 1 }),
    mod.TabsError,
    'invalid_window',
  );
  assert.equal(fake.tabs.has(ensured.tab.id), true);

  await rejectsCode(mod.closeOwnTab({ api: fake.api, tabId: -1 }), mod.TabsError, 'invalid_tab');
  await rejectsCode(
    mod.closeOwnTab({ api: fake.api, tabId: ensured.tab.id, windowId: -3 }),
    mod.TabsError,
    'invalid_window',
  );

  const outcome = await mod.closeOwnTab({
    api: fake.api,
    tabId: ensured.tab.id,
    windowId: ensured.windowId,
  });
  assert.equal(outcome.closed, true);

  assert.deepEqual(await mod.closeOwnTab({ api: fake.api, tabId: 9999 }), {
    closed: false,
    windowClosed: false,
  });
});

test('closeOwnTab reports a window already closed with its last tab', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser({ autoCloseWindow: true });
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  fake.clearCalls();

  const outcome = await mod.closeOwnTab({ api: fake.api, tabId: ensured.tab.id });

  assert.deepEqual(outcome, { closed: true, windowClosed: true });
  assert.equal(fake.countOf('windows.remove'), 0);
  assert.equal(fake.windows.has(ensured.windowId), false);
});

test('closeOwnTab reports false when the window survives a failed removal', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  fake.failNext('windows.remove', new Error('denied'));

  const outcome = await mod.closeOwnTab({ api: fake.api, tabId: ensured.tab.id });

  assert.deepEqual(outcome, { closed: true, windowClosed: false });
  assert.equal(fake.windows.has(ensured.windowId), true);
});

test('closeOwnTab reports true when the window vanished before removal failed', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });
  fake.api.windows.remove = async (windowId) => {
    fake.windows.delete(windowId);
    throw new Error('raced with the browser');
  };

  const outcome = await mod.closeOwnTab({ api: fake.api, tabId: ensured.tab.id });

  assert.deepEqual(outcome, { closed: true, windowClosed: true });
});

test('closeOwnTab surfaces typed errors from the remove API', async () => {
  const mod = await freshTabs();
  const fake = createFakeBrowser();
  const ensured = await mod.ensureGeminiTab({ api: fake.api });

  const noRemove = { ...fake.api, tabs: { ...fake.api.tabs, remove: undefined } };
  await rejectsCode(mod.closeOwnTab({ api: noRemove, tabId: ensured.tab.id }), mod.TabsError, 'api_missing');

  fake.failNext('tabs.remove', new Error('denied'));
  await rejectsCode(mod.closeOwnTab({ api: fake.api, tabId: ensured.tab.id }), mod.TabsError, 'api_failed');
  assert.equal(fake.tabs.has(ensured.tab.id), true);
});
