// Unit regressions for background worker behavior that is pure enough to
// drive in-process: the media-capture URL fallback timer added for live
// download-menu clicks that never produce a download.
//
// The real extension/background.js module is imported once with a small fake
// chrome.* runtime (no browser, no network). Media messages go through the
// registered runtime.onMessage listener exactly like the content script's
// GA_MEDIA_PREPARE / GA_MEDIA_WAIT / GA_MEDIA_RELEASE handshake.

import assert from "node:assert/strict";
import test from "node:test";

const IMAGE_URL = "https://lh3.googleusercontent.com/generated/fallback.png";

function makeStorageArea() {
  const values = new Map();
  const area = {
    async get(keys, callback) {
      const out = {};
      if (keys === null || keys === undefined) {
        for (const [key, value] of values) out[key] = structuredClone(value);
      } else if (typeof keys === "string") {
        if (values.has(keys)) out[keys] = structuredClone(values.get(keys));
      } else if (Array.isArray(keys)) {
        for (const key of keys) if (values.has(key)) out[key] = structuredClone(values.get(key));
      } else if (keys && typeof keys === "object") {
        for (const [key, fallback] of Object.entries(keys)) {
          out[key] = values.has(key) ? structuredClone(values.get(key)) : fallback;
        }
      }
      if (typeof callback === "function") callback(out);
      return out;
    },
    async set(items, callback) {
      for (const [key, value] of Object.entries(items)) values.set(key, structuredClone(value));
      if (typeof callback === "function") callback();
    },
    async remove(keys, callback) {
      for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
      if (typeof callback === "function") callback();
    },
    async clear(callback) {
      values.clear();
      if (typeof callback === "function") callback();
    },
    async setAccessLevel() {},
  };
  return area;
}

test("background: media URL fallback is scheduled once at the window and fails unsafe slots fast", { timeout: 15000 }, async () => {
  const listeners = { message: [], changed: [], alarm: [] };
  const downloadCalls = [];
  const downloadItems = new Map();
  let nextDownloadId = 200;

  const runtimeId = "pmmdhfddglheeneepgmodfmioghcihin";
  const nativePort = {
    name: "com.gemini.advice.host",
    postMessage() {},
    disconnect() {},
    onMessage: { addListener() {} },
    onDisconnect: { addListener() {} },
  };
  const runtime = {
    id: runtimeId,
    lastError: undefined,
    getURL(pathname) {
      return `chrome-extension://${this.id}/${pathname}`;
    },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    onMessage: {
      addListener(fn) {
        listeners.message.push(fn);
      },
    },
    onConnect: { addListener() {} },
    connectNative() {
      return nativePort;
    },
    sendMessage(message, callback) {
      if (typeof callback === "function") callback({ ok: true });
      return Promise.resolve({ ok: true });
    },
  };

  const chrome = {
    runtime,
    storage: {
      local: makeStorageArea(),
      session: makeStorageArea(),
      sync: makeStorageArea(),
    },
    alarms: {
      onAlarm: {
        addListener(fn) {
          listeners.alarm.push(fn);
        },
      },
      create: async () => {},
      get: async () => null,
      clear: async () => true,
    },
    tabs: {
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
      onActivated: { addListener() {} },
      async get() {
        throw new Error("no tabs in unit harness");
      },
      async query() {
        return [];
      },
      async sendMessage() {
        return { ok: true };
      },
    },
    downloads: {
      onDeterminingFilename: { addListener() {} },
      onChanged: {
        addListener(fn) {
          listeners.changed.push(fn);
        },
      },
      async download(options, callback) {
        downloadCalls.push(options);
        const id = nextDownloadId;
        nextDownloadId += 1;
        if (typeof callback === "function") callback(id);
        return id;
      },
      async search(query, callback) {
        let out = [];
        if (query && typeof query === "object" && query.id !== undefined) {
          const item = downloadItems.get(query.id);
          if (item) out = [item];
        } else {
          out = [...downloadItems.values()];
        }
        if (typeof callback === "function") callback(out);
        return out;
      },
      async cancel() {},
      async removeFile() {},
      async erase() {},
    },
  };

  const previousChrome = globalThis.chrome;
  globalThis.chrome = chrome;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realDateNow = Date.now;
  const realImport = await import("../../extension/background.js");
  assert.equal(typeof realImport, "object");
  // Let the boot reconciliation finish before sending media messages.
  await new Promise((resolve) => realSetTimeout(resolve, 50));

  const listener = listeners.message[0];
  assert.equal(typeof listener, "function");
  const sender = { id: runtimeId, tab: { id: 7, url: "https://gemini.google.com/app" } };
  const send = (message) =>
    new Promise((resolve) => {
      const returned = listener(message, sender, resolve);
      if (returned === false) resolve(undefined);
    });

  const installFakeTimers = () => {
    const timers = [];
    globalThis.setTimeout = (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    };
    globalThis.clearTimeout = (timer) => {
      if (timer) timer.cleared = true;
    };
    return timers;
  };

  const release = async (token) => {
    const reply = await send({ type: "GA_MEDIA_RELEASE", token, cancel: true });
    assert.equal(reply.ok, true);
  };

  try {
    // -----------------------------------------------------------------
    // 1. Fast click failure path (< 5 s elapsed): one timer at the
    // fallback window, not the full capture timeout.
    // -----------------------------------------------------------------
    const prepared = await send({
      type: "GA_MEDIA_PREPARE",
      jobId: "gj_fallback_sched",
      deadlineMs: 60000,
      slots: [{ i: 0, url: IMAGE_URL, kind: "image", mime: "image/png", mode: "download" }],
    });
    assert.equal(prepared.ok, true);

    const timers = installFakeTimers();
    const waitPromise = send({ type: "GA_MEDIA_WAIT", token: prepared.token, timeoutMs: 10000 });
    await new Promise((resolve) => realSetTimeout(resolve, 20));

    const fallbackTimers = timers.filter((timer) => !timer.cleared && timer.ms >= 4500 && timer.ms <= 5500);
    assert.equal(fallbackTimers.length, 1, `expected one fallback timer, saw ${JSON.stringify(timers.map((t) => t.ms))}`);
    assert.equal(downloadCalls.length, 0, "no download starts before the fallback window");
    fallbackTimers[0].fn();
    await new Promise((resolve) => realSetTimeout(resolve, 20));

    assert.equal(downloadCalls.length, 1);
    assert.deepEqual(downloadCalls[0], {
      url: IMAGE_URL,
      filename: "gemini-advice/gj_fallback_sched/00-image.png",
      conflictAction: "uniquify",
      saveAs: false,
    });
    // Firing the timer twice or waiting longer must not start a second fallback.
    assert.equal(timers.filter((timer) => !timer.cleared && timer.ms <= 5500).length, 1);

    const downloadId = nextDownloadId - 1;
    const localPath = `/home/user/Downloads/${downloadCalls[0].filename}`;
    downloadItems.set(downloadId, {
      id: downloadId,
      url: IMAGE_URL,
      finalUrl: IMAGE_URL,
      filename: localPath,
      mime: "image/png",
      fileSize: 1234,
      state: "complete",
      exists: true,
      danger: "safe",
    });
    for (const changedListener of listeners.changed) {
      changedListener({ id: downloadId, state: { current: "complete" } });
    }
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    const outcome = await waitPromise;
    assert.equal(outcome.ok, true);
    assert.deepEqual(
      outcome.media.map((entry) => ({ i: entry.i, ok: entry.ok, kind: entry.kind, path: entry.path, mime: entry.mime, bytes: entry.bytes })),
      [{ i: 0, ok: true, kind: "image", path: localPath, mime: "image/png", bytes: 1234 }],
    );
    await release(prepared.token);
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;

    // -----------------------------------------------------------------
    // 2. Click window already elapsed when WAIT arrives: fallback runs
    // immediately without a timer.
    // -----------------------------------------------------------------
    const duePrepared = await send({
      type: "GA_MEDIA_PREPARE",
      jobId: "gj_fallback_due",
      deadlineMs: 60000,
      slots: [{ i: 0, url: IMAGE_URL, kind: "image", mime: "image/png", mode: "download" }],
    });
    assert.equal(duePrepared.ok, true);
    const dueTimers = installFakeTimers();
    Date.now = () => realDateNow() + 6000;
    const dueWait = send({ type: "GA_MEDIA_WAIT", token: duePrepared.token, timeoutMs: 10000 });
    await new Promise((resolve) => realSetTimeout(resolve, 20));
    Date.now = realDateNow;
    assert.equal(downloadCalls.length, 2, "the elapsed fallback window runs immediately");
    assert.equal(downloadCalls[1].filename, "gemini-advice/gj_fallback_due/00-image.png");
    assert.equal(
      dueTimers.filter((timer) => !timer.cleared && timer.ms >= 4500 && timer.ms <= 5500).length,
      0,
      "no extra fallback timer is armed when the window already elapsed",
    );
    const dueId = nextDownloadId - 1;
    const duePath = `/home/user/Downloads/${downloadCalls[1].filename}`;
    downloadItems.set(dueId, {
      id: dueId,
      url: IMAGE_URL,
      finalUrl: IMAGE_URL,
      filename: duePath,
      mime: "image/png",
      fileSize: 99,
      state: "complete",
      exists: true,
      danger: "safe",
    });
    for (const changedListener of listeners.changed) {
      changedListener({ id: dueId, state: { current: "complete" } });
    }
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    const dueOutcome = await dueWait;
    assert.equal(dueOutcome.media[0].ok, true);
    assert.equal(dueOutcome.media[0].path, duePath);
    await release(duePrepared.token);
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;

    // -----------------------------------------------------------------
    // 3. Unsafe/non-https slot fails fast at the fallback window instead
    // of waiting out the whole per-kind capture timeout.
    // -----------------------------------------------------------------
    const unsafePrepared = await send({
      type: "GA_MEDIA_PREPARE",
      jobId: "gj_fallback_unsafe",
      deadlineMs: 60000,
      slots: [{ i: 0, url: "https://evil.example/never.png", kind: "image", mime: "image/png", mode: "download" }],
    });
    assert.equal(unsafePrepared.ok, true);
    const unsafeTimers = installFakeTimers();
    const unsafeWait = send({ type: "GA_MEDIA_WAIT", token: unsafePrepared.token, timeoutMs: 10000 });
    await new Promise((resolve) => realSetTimeout(resolve, 20));
    const unsafeFallback = unsafeTimers.find((timer) => !timer.cleared && timer.ms >= 4500 && timer.ms <= 5500);
    assert.ok(unsafeFallback, "the fallback timer is still armed for unsafe slots");
    const callsBefore = downloadCalls.length;
    unsafeFallback.fn();
    await new Promise((resolve) => realSetTimeout(resolve, 20));
    const unsafeOutcome = await unsafeWait;
    assert.equal(downloadCalls.length, callsBefore, "unsafe URLs are never passed to downloads.download");
    assert.equal(unsafeOutcome.media[0].ok, false);
    assert.equal(unsafeOutcome.media[0].flag, "media_download_failed");
    assert.ok(unsafeOutcome.flags.includes("media_download_failed"));
    await release(unsafePrepared.token);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    Date.now = realDateNow;
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
  }
});
