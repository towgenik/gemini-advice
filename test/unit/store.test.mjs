/**
 * Unit tests for extension/lib/store.js.
 *
 * Zero dependencies, no browser, no processes. Storage areas and IndexedDB are
 * injected fakes: storage.local/session/sync are exercised in both promise and
 * callback styles, and the journal runs against both the real Journal class
 * (over a minimal in-memory IndexedDB) and the explicit MemoryJournal.
 *
 * Run: node --test test/unit/store.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BY_JOB_INDEX,
  DEFAULT_SETTINGS_MAX_BYTES,
  EVENTS_STORE,
  EVENT_ID_INDEX,
  JOB_INDEX_KEY,
  JOB_PREFIX,
  JOURNAL_DB_NAME,
  JOURNAL_DB_VERSION,
  Journal,
  JobStore,
  MemoryJournal,
  OUTBOX_INDEX_KEY,
  OUTBOX_PREFIX,
  Outbox,
  PAYLOADS_STORE,
  SESSION_PREFIX,
  SETTINGS_KEY,
  STORE_SCHEMA_VERSION,
  StoreError,
  TERMINAL_JOB_STATES,
  createJobStore,
  createMemoryJournal,
  createOutbox,
  isTerminalJobState,
  openJournal,
  resolveExtensionApi,
  resolveStorageAreas,
  setStorageAccessLevel,
} from '../../extension/lib/store.js';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function fakeClock(start = 0) {
  let now = start;
  return {
    now: () => now,
    set(value) {
      now = value;
    },
    advance(ms) {
      now += ms;
    },
  };
}

function hasCode(code) {
  return (error) => {
    assert.ok(error instanceof StoreError, `expected a StoreError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

function clone(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

/**
 * In-memory stand-in for a WebExtension storage area. `style: 'callback'`
 * behaves like the callback API (the store's callback argument is honoured);
 * the default returns promises. Values are cloned like real storage.
 */
function createFakeStorageArea(options = {}) {
  const style = options.style ?? 'promise';
  const data = new Map();
  for (const [key, value] of Object.entries(options.initial ?? {})) {
    data.set(key, clone(value));
  }
  const calls = { get: [], set: [], remove: [], setAccessLevel: [] };

  const snapshot = () => {
    const out = {};
    for (const [key, value] of data) out[key] = clone(value);
    return out;
  };

  const read = (keys) => {
    if (keys === null || keys === undefined) return snapshot();
    if (typeof keys === 'string') {
      return data.has(keys) ? { [keys]: clone(data.get(keys)) } : {};
    }
    if (Array.isArray(keys)) {
      const out = {};
      for (const key of keys) if (data.has(key)) out[key] = clone(data.get(key));
      return out;
    }
    if (typeof keys === 'object') {
      const out = {};
      for (const [key, fallback] of Object.entries(keys)) {
        out[key] = data.has(key) ? clone(data.get(key)) : clone(fallback);
      }
      return out;
    }
    return {};
  };

  const invoke = (method, args, run) => {
    const callback = typeof args.at(-1) === 'function' ? args.pop() : null;
    calls[method].push([...args]);
    if (style === 'callback') {
      if (!callback) return run();
      queueMicrotask(() => callback(run()));
      return undefined;
    }
    return Promise.resolve().then(run);
  };

  return {
    snapshot,
    calls,
    has: (key) => data.has(key),
    get: (...args) => invoke('get', args, () => read(args[0])),
    set: (...args) =>
      invoke('set', args, () => {
        for (const [key, value] of Object.entries(args[0])) data.set(key, clone(value));
      }),
    remove: (...args) =>
      invoke('remove', args, () => {
        for (const key of Array.isArray(args[0]) ? args[0] : [args[0]]) data.delete(key);
      }),
    setAccessLevel: (...args) =>
      invoke('setAccessLevel', args, () => {
        if (options.failAccessLevel) throw options.failAccessLevel;
      }),
  };
}

function idbRank(value) {
  if (typeof value === 'number') return 0;
  if (value instanceof Date) return 1;
  if (typeof value === 'string') return 2;
  if (Array.isArray(value)) return 4;
  return 3;
}

function compareIdbKeys(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    const length = Math.min(a.length, b.length);
    for (let i = 0; i < length; i += 1) {
      const compared = compareIdbKeys(a[i], b[i]);
      if (compared !== 0) return compared;
    }
    return a.length - b.length;
  }
  const rankA = idbRank(a);
  const rankB = idbRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (typeof a === 'number') return a - b;
  if (typeof a === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (a instanceof Date) return a.getTime() - b.getTime();
  return 0;
}

function keyFor(record, keyPath) {
  if (Array.isArray(keyPath)) return keyPath.map((path) => record?.[path]);
  return record?.[keyPath];
}

function encodeKey(key) {
  if (key instanceof Date) return `d:${key.getTime()}`;
  if (Array.isArray(key)) return `a:[${key.map(encodeKey).join(',')}]`;
  if (typeof key === 'number') return `n:${key}`;
  if (typeof key === 'string') return `s:${key}`;
  return `j:${JSON.stringify(key)}`;
}

/**
 * Minimal in-memory IndexedDB covering exactly what store.js uses: versioned
 * open with an upgrade transaction, object stores with key paths, non-unique
 * indexes, requests and index cursors. Requests run on a microtask queue so
 * handlers assigned after the call still fire, like the real async API.
 *
 * Fault injection (all optional): openThrows, openError, blocked, skipUpgrade,
 * failReads, failGetKey, failPut, failAdd.
 */
function makeFakeIndexedDB(options = {}) {
  const databases = new Map();
  const opens = [];

  class FakeRequest {
    constructor() {
      this.result = undefined;
      this.error = null;
      this.onsuccess = null;
      this.onerror = null;
      this.onupgradeneeded = null;
      this.onblocked = null;
      this.transaction = null;
    }
  }

  class FakeStoreData {
    constructor(name, { keyPath } = {}) {
      this.name = name;
      this.keyPath = keyPath;
      this.records = new Map();
      this.indexes = new Map();
      this.indexNames = { contains: (indexName) => this.indexes.has(indexName) };
    }

    createIndex(name, keyPath, indexOptions = {}) {
      this.indexes.set(name, { name, keyPath, unique: Boolean(indexOptions.unique) });
      return { name, keyPath };
    }
  }

  class FakeTransaction {
    constructor(db, storeNames, mode) {
      this.db = db;
      this.storeNames = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
      this.mode = mode;
      this.error = null;
      this.oncomplete = null;
      this.onerror = null;
      this.onabort = null;
      this.tasks = [];
      this.scheduled = false;
      this.finished = false;
    }

    objectStore(name) {
      if (!this.db.stores.has(name)) throw new Error(`NotFoundError: object store ${name}`);
      if (this.storeNames.length > 0 && !this.storeNames.includes(name)) {
        throw new Error(`NotFoundError: ${name} is not in the transaction`);
      }
      return new FakeObjectStore(this, this.db.stores.get(name));
    }

    abort() {
      if (this.finished) return;
      this.finished = true;
      this.tasks.length = 0;
      queueMicrotask(() => this.onabort?.());
    }

    enqueue(task) {
      if (this.finished) return;
      this.tasks.push(task);
      this.schedule();
    }

    schedule() {
      if (this.scheduled || this.finished) return;
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        if (this.finished) return;
        const task = this.tasks.shift();
        if (task) {
          try {
            task();
          } catch (error) {
            this.fail(error);
            return;
          }
        }
        if (this.tasks.length > 0) this.schedule();
        else this.complete();
      });
    }

    complete() {
      if (this.finished) return;
      this.finished = true;
      this.oncomplete?.();
    }

    fail(error) {
      if (this.finished) return;
      this.finished = true;
      this.error = error;
      this.onerror?.();
    }
  }

  class FakeObjectStore {
    constructor(tx, data) {
      this.tx = tx;
      this.data = data;
    }

    get keyPath() {
      return this.data.keyPath;
    }

    get indexNames() {
      return this.data.indexNames;
    }

    createIndex(name, keyPath, indexOptions) {
      return this.data.createIndex(name, keyPath, indexOptions);
    }

    index(name) {
      const definition = this.data.indexes.get(name);
      if (!definition) throw new Error(`NotFoundError: index ${name}`);
      return new FakeIndex(this.tx, this.data, definition);
    }

    request(run) {
      const request = new FakeRequest();
      this.tx.enqueue(() => {
        try {
          run(request);
        } catch (error) {
          request.error = error;
          request.onerror?.();
          throw error;
        }
      });
      return request;
    }

    add(record) {
      if (options.failAdd) throw options.failAdd;
      const key = keyFor(record, this.data.keyPath);
      const encoded = encodeKey(key);
      if (this.data.records.has(encoded)) throw new Error('ConstraintError: key already exists');
      this.data.records.set(encoded, { key, value: structuredClone(record) });
      return this.request(() => {});
    }

    put(record) {
      const key = keyFor(record, this.data.keyPath);
      this.data.records.set(encodeKey(key), { key, value: structuredClone(record) });
      return this.request(() => {
        if (options.failPut) throw options.failPut;
      });
    }

    get(key) {
      return this.request((request) => {
        if (options.failReads) throw options.failReads;
        const entry = this.data.records.get(encodeKey(key));
        request.result =
          entry === undefined
            ? undefined
            : options.rawReads
              ? entry.value
              : structuredClone(entry.value);
        request.onsuccess?.();
      });
    }

    getKey(key) {
      return this.request((request) => {
        if (options.failGetKey) throw options.failGetKey;
        request.result = this.data.records.has(encodeKey(key)) ? key : undefined;
        request.onsuccess?.();
      });
    }

    delete(key) {
      this.data.records.delete(encodeKey(key));
      return this.request(() => {});
    }
  }

  class FakeIndex {
    constructor(tx, data, definition) {
      this.tx = tx;
      this.data = data;
      this.definition = definition;
    }

    matches(indexKey) {
      const wanted = encodeKey(indexKey);
      const rows = [];
      for (const entry of this.data.records.values()) {
        const value = keyFor(entry.value, this.definition.keyPath);
        if (value === undefined) continue;
        if (encodeKey(value) === wanted) rows.push(entry);
      }
      rows.sort((a, b) => compareIdbKeys(a.key, b.key));
      return rows;
    }

    request(run) {
      const request = new FakeRequest();
      this.tx.enqueue(() => {
        try {
          run(request);
        } catch (error) {
          request.error = error;
          request.onerror?.();
          throw error;
        }
      });
      return request;
    }

    getKey(indexKey) {
      return this.request((request) => {
        const [first] = this.matches(indexKey);
        request.result = first === undefined ? undefined : first.key;
        request.onsuccess?.();
      });
    }

    getAll(indexKey) {
      return this.request((request) => {
        if (options.failReads) throw options.failReads;
        request.result = this.matches(indexKey).map((entry) => structuredClone(entry.value));
        request.onsuccess?.();
      });
    }

    count(indexKey) {
      return this.request((request) => {
        if (options.failReads) throw options.failReads;
        request.result = this.matches(indexKey).length;
        request.onsuccess?.();
      });
    }

    openCursor(indexKey) {
      const rows = this.matches(indexKey);
      let position = 0;
      const request = new FakeRequest();
      const tx = this.tx;
      const data = this.data;
      const cursor = {
        get value() {
          return rows[position] ? structuredClone(rows[position].value) : undefined;
        },
        get primaryKey() {
          return rows[position]?.key;
        },
        delete() {
          if (rows[position]) data.records.delete(encodeKey(rows[position].key));
        },
        continue() {
          position += 1;
          tx.enqueue(() => {
            request.result = position < rows.length ? cursor : null;
            request.onsuccess?.();
          });
        },
      };
      tx.enqueue(() => {
        request.result = rows.length > 0 ? cursor : null;
        request.onsuccess?.();
      });
      return request;
    }
  }

  class FakeDatabase {
    constructor(name, version) {
      this.name = name;
      this.version = version;
      this.stores = new Map();
      this.objectStoreNames = { contains: (storeName) => this.stores.has(storeName) };
      this.onversionchange = null;
      this.closed = false;
    }

    createObjectStore(name, storeOptions = {}) {
      if (this.stores.has(name)) throw new Error(`ConstraintError: store ${name} exists`);
      const data = new FakeStoreData(name, storeOptions);
      this.stores.set(name, data);
      return data;
    }

    transaction(storeNames, mode = 'readonly') {
      if (this.closed) throw new Error('InvalidStateError: database is closed');
      return new FakeTransaction(this, storeNames, mode);
    }

    close() {
      this.closed = true;
    }
  }

  function open(name, version = 1) {
    opens.push({ name, version });
    if (options.openThrows) throw options.openThrows;
    const request = new FakeRequest();
    queueMicrotask(() => {
      if (options.blocked) {
        request.onblocked?.();
        return;
      }
      if (options.openError) {
        request.error = options.openError;
        request.onerror?.();
        return;
      }
      let db = databases.get(name);
      const needsUpgrade = !db || db.closed || db.version < version;
      if (!db || db.closed) {
        db = new FakeDatabase(name, version);
        databases.set(name, db);
      }
      request.result = db;
      if (needsUpgrade && !options.skipUpgrade) {
        request.transaction = new FakeTransaction(db, [], 'versionchange');
        request.onupgradeneeded?.();
      }
      request.onsuccess?.();
    });
    return request;
  }

  return { indexedDBFactory: { open }, state: { databases, opens } };
}

/* -------------------------------------------------------------------------- */
/* API resolution and access levels                                           */
/* -------------------------------------------------------------------------- */

test('constants and API resolution prefer browser, then chrome, then injection', () => {
  assert.equal(STORE_SCHEMA_VERSION, 1);
  assert.equal(JOURNAL_DB_NAME, 'journal');
  assert.equal(JOURNAL_DB_VERSION, 1);
  assert.equal(DEFAULT_SETTINGS_MAX_BYTES, 7168);
  assert.ok(TERMINAL_JOB_STATES.includes('complete'));
  assert.equal(isTerminalJobState('complete'), true);
  assert.equal(isTerminalJobState('running'), false);
  assert.equal(isTerminalJobState(42), false);
  assert.equal(isTerminalJobState('custom', new Set(['custom'])), true);
  assert.equal(isTerminalJobState('custom', ['custom']), true);

  const browser = {
    storage: {
      local: { name: 'browser-local' },
      session: { name: 'browser-session' },
      sync: { name: 'browser-sync' },
    },
  };
  const chrome = { storage: { local: { name: 'chrome-local' } } };
  assert.equal(resolveExtensionApi({ browser, chrome }), browser);
  assert.equal(resolveExtensionApi({ chrome }), chrome);
  assert.equal(resolveExtensionApi({}), null);

  const areas = resolveStorageAreas({ scope: { browser } });
  assert.equal(areas.storageLocal, browser.storage.local);
  assert.equal(areas.storageSession, browser.storage.session);
  assert.equal(areas.storageSync, browser.storage.sync);

  const injected = { storageLocal: { name: 'injected' } };
  const mixed = resolveStorageAreas({ ...injected, scope: { browser } });
  assert.equal(mixed.storageLocal, injected.storageLocal);
  assert.equal(mixed.storageSession, browser.storage.session);

  assert.deepEqual(resolveStorageAreas({}), {
    storageLocal: null,
    storageSession: null,
    storageSync: null,
  });

  assert.ok(createJobStore({ storageLocal: createFakeStorageArea() }) instanceof JobStore);
});

test('setAccessLevel asks local and session for trusted contexts and never throws', async () => {
  const local = createFakeStorageArea();
  const session = createFakeStorageArea({ style: 'callback' });
  const store = new JobStore({ storageLocal: local, storageSession: session, now: () => 1 });

  const report = await store.setAccessLevel();
  assert.deepEqual(report, {
    level: 'TRUSTED_CONTEXTS',
    local: true,
    session: true,
    errors: [],
  });
  assert.deepEqual(local.calls.setAccessLevel, [[{ accessLevel: 'TRUSTED_CONTEXTS' }]]);
  assert.deepEqual(session.calls.setAccessLevel, [[{ accessLevel: 'TRUSTED_CONTEXTS' }]]);

  const explicit = await setStorageAccessLevel({
    storageLocal: local,
    storageSession: session,
    level: 'TRUSTED_AND_UNTRUSTED_CONTEXTS',
  });
  assert.equal(explicit.level, 'TRUSTED_AND_UNTRUSTED_CONTEXTS');
  assert.equal(explicit.local, true);

  const odd = await setStorageAccessLevel({ storageLocal: local, level: 'something-else' });
  assert.equal(odd.level, 'TRUSTED_CONTEXTS');
  assert.equal(odd.session, false);

  const failing = createFakeStorageArea({ failAccessLevel: new Error('nope') });
  const failed = await setStorageAccessLevel({ storageLocal: failing });
  assert.equal(failed.local, false);
  assert.equal(failed.errors.length, 1);
  assert.equal(failed.errors[0].code, 'access_level_failed');
  assert.deepEqual(failed.errors[0].details, { area: 'local' });

  const bare = await setStorageAccessLevel({});
  assert.deepEqual(bare, {
    level: 'TRUSTED_CONTEXTS',
    local: false,
    session: false,
    errors: [],
  });
});

/* -------------------------------------------------------------------------- */
/* JobStore: jobs                                                             */
/* -------------------------------------------------------------------------- */

test('saveJob persists a job record and keeps the index in step', async () => {
  const clock = fakeClock(1000);
  const local = createFakeStorageArea();
  const store = new JobStore({ storageLocal: local, now: clock.now });

  const saved = await store.saveJob({
    id: 'job-1',
    requestId: 'req-1',
    state: 'queued',
    seq: 1,
    prompt: 'hi',
  });
  assert.equal(saved.id, 'job-1');
  assert.equal(saved.createdAt, 1000);
  assert.equal(saved.updatedAt, 1000);

  const raw = local.snapshot();
  assert.deepEqual(raw[`${JOB_PREFIX}job-1`], saved);
  assert.equal(raw[JOB_INDEX_KEY].version, 1);
  assert.equal(raw[JOB_INDEX_KEY].revision, 1);
  assert.deepEqual(raw[JOB_INDEX_KEY].entries['job-1'], {
    id: 'job-1',
    requestId: 'req-1',
    state: 'queued',
    seq: 1,
    schemaVersion: null,
    createdAt: 1000,
    updatedAt: 1000,
  });

  assert.deepEqual(await store.getJob('job-1'), saved);
  assert.equal(await store.getJob('missing'), null);

  clock.set(2000);
  const updated = await store.saveJob({ id: 'job-1', state: 'complete', schemaVersion: 2, createdAt: 5 });
  assert.equal(updated.createdAt, 1000, 'createdAt survives from the index');
  assert.equal(updated.updatedAt, 2000);
  assert.equal(updated.requestId, undefined, 'save replaces rather than merges');
  assert.equal(local.snapshot()[JOB_INDEX_KEY].revision, 2);

  const aliased = await store.saveJob({ jobId: 'job-2', state: 'running' });
  assert.equal(aliased.id, 'job-2');
  assert.deepEqual(await store.getJob('job-2'), aliased);

  aliased.state = 'mutated';
  assert.equal((await store.getJob('job-2')).state, 'running', 'reads return clones');

  await assert.rejects(store.saveJob(null), hasCode('invalid_job'));
  await assert.rejects(store.saveJob({ id: '' }), hasCode('invalid_id'));
  await assert.rejects(store.saveJob({ id: 'big', value: 10n }), hasCode('invalid_job'));
  await assert.rejects(store.saveJob({ id: 'token', token: 'secret' }), hasCode('secret_not_storable'));
  await assert.rejects(store.getJob(''), hasCode('invalid_id'));
});

test('listJobs hides terminal jobs, orders newest first and tolerates corrupt indexes', async () => {
  const clock = fakeClock(100);
  const local = createFakeStorageArea();
  const store = new JobStore({ storageLocal: local, now: clock.now });

  await store.saveJob({ id: 'a', state: 'running' });
  clock.set(200);
  await store.saveJob({ id: 'b', state: 'complete' });
  clock.set(300);
  await store.saveJob({ id: 'c', state: 'queued' });
  clock.set(400);
  await store.saveJob({ id: 'd', state: 'partial' });

  assert.deepEqual((await store.listJobs()).map((job) => job.id), ['c', 'a']);
  assert.deepEqual(
    (await store.listJobs({ includeTerminal: true })).map((job) => job.id),
    ['d', 'c', 'b', 'a'],
  );
  assert.deepEqual((await store.listJobs({ limit: 1 })).map((job) => job.id), ['c']);
  assert.deepEqual(
    (await store.listJobs({ terminalStates: new Set(['queued']) })).map((job) => job.id),
    ['d', 'b', 'a'],
  );

  const raw = local.snapshot();
  raw[JOB_INDEX_KEY].entries.ghost = { id: 'ghost' };
  raw[JOB_INDEX_KEY].entries.bad = { id: 'bad' };
  raw[`${JOB_PREFIX}bad`] = 'not-a-record';
  await local.set({ [JOB_INDEX_KEY]: raw[JOB_INDEX_KEY], [`${JOB_PREFIX}bad`]: 'not-a-record' });
  assert.deepEqual(
    (await store.listJobs({ includeTerminal: true })).map((job) => job.id),
    ['d', 'c', 'b', 'a'],
    'index entries without a matching record are skipped',
  );

  await local.set({
    [JOB_INDEX_KEY]: { legacy: { state: 'running', updatedAt: 50 } },
    [`${JOB_PREFIX}legacy`]: { id: 'legacy', state: 'running', updatedAt: 50 },
  });
  assert.deepEqual((await store.listJobs()).map((job) => job.id), ['legacy'], 'legacy bare-map index');

  await local.set({
    [JOB_INDEX_KEY]: [{ id: 'arrayjob', state: 'running' }],
    [`${JOB_PREFIX}arrayjob`]: { id: 'arrayjob', state: 'running', updatedAt: 10 },
  });
  assert.deepEqual((await store.listJobs()).map((job) => job.id), ['arrayjob'], 'array index');

  await local.set({ [JOB_INDEX_KEY]: 'garbage' });
  assert.deepEqual(await store.listJobs(), [], 'garbage index reads as empty');

  await assert.rejects(store.listJobs({ limit: -1 }), hasCode('invalid_limit'));
});

test('deleteJob removes the record and index entry and reports existence', async () => {
  const local = createFakeStorageArea();
  const store = new JobStore({ storageLocal: local, now: () => 1 });
  await store.saveJob({ id: 'x', state: 'running' });

  assert.equal(await store.deleteJob('x'), true);
  assert.equal(await store.getJob('x'), null);
  assert.deepEqual(local.snapshot()[JOB_INDEX_KEY].entries, {});
  assert.equal(await store.deleteJob('x'), false);

  await local.set({ [`${JOB_PREFIX}orphan`]: { id: 'orphan' } });
  assert.equal(await store.deleteJob('orphan'), false);
  assert.equal(local.snapshot()[`${JOB_PREFIX}orphan`], undefined);

  await assert.rejects(store.deleteJob(''), hasCode('invalid_id'));
});

test('prune enforces age and record caps, removes junk and rebuilds the index', async () => {
  const clock = fakeClock(10_000);
  const local = createFakeStorageArea();
  const store = new JobStore({ storageLocal: local, now: clock.now });

  clock.set(8_000);
  await store.saveJob({ id: 'old', state: 'running' });
  clock.set(9_500);
  await store.saveJob({ id: 'b', state: 'running' });
  clock.set(9_600);
  await store.saveJob({ id: 'c', state: 'running' });
  clock.set(10_000);
  await local.set({
    [`${JOB_PREFIX}junk`]: 42,
    [`${JOB_PREFIX}orphan`]: { id: 'ignored', state: 'x', updatedAt: 9_900 },
    unrelated: true,
  });

  const report = await store.prune({ maxRecords: 2, maxAgeMs: 1_000 });
  assert.equal(report.scanned, 4);
  assert.deepEqual(report.kept, ['orphan', 'c']);
  assert.deepEqual([...report.removed].sort(), ['b', 'old']);

  const raw = local.snapshot();
  assert.equal(raw[`${JOB_PREFIX}old`], undefined);
  assert.equal(raw[`${JOB_PREFIX}b`], undefined);
  assert.equal(raw[`${JOB_PREFIX}junk`], undefined);
  assert.equal(raw[`${JOB_PREFIX}orphan`].updatedAt, 9_900);
  assert.equal(raw.unrelated, true);
  assert.deepEqual(Object.keys(raw[JOB_INDEX_KEY].entries).sort(), ['c', 'orphan']);

  const all = await store.prune({ maxRecords: 10, maxAgeMs: Infinity });
  assert.deepEqual(all.removed, []);
  assert.deepEqual([...all.kept].sort(), ['c', 'orphan']);

  const none = await store.prune({ maxRecords: 0, maxAgeMs: Infinity });
  assert.deepEqual(none.kept, []);
  assert.deepEqual([...none.removed].sort(), ['c', 'orphan']);
  assert.deepEqual(local.snapshot()[JOB_INDEX_KEY].entries, {});

  await assert.rejects(store.prune({ maxRecords: -1 }), hasCode('invalid_limit'));
  await assert.rejects(store.prune({ maxAgeMs: Number.NaN }), hasCode('invalid_limit'));
});

/* -------------------------------------------------------------------------- */
/* JobStore: failure handling                                                 */
/* -------------------------------------------------------------------------- */

test('storage-dependent methods reject with storage_unavailable when areas are missing', async () => {
  const store = new JobStore({});
  const calls = [
    () => store.saveJob({ id: 'x' }),
    () => store.getJob('x'),
    () => store.listJobs(),
    () => store.deleteJob('x'),
    () => store.prune(),
    () => store.saveSettings({ a: 1 }),
    () => store.getSettings(),
    () => store.clearSettings(),
    () => store.setSessionState('k', 1),
    () => store.getSessionState('k'),
    () => store.deleteSessionState('k'),
    () => store.enqueueOutbox({ id: 'o' }),
    () => store.listOutbox(),
    () => store.getOutbox('o'),
    () => store.markDelivered('o'),
    () => store.deleteOutbox('o'),
    () => store.pruneOutbox(),
  ];
  for (const call of calls) {
    await assert.rejects(call(), hasCode('storage_unavailable'));
  }

  assert.throws(() => new JobStore({ now: 5 }), hasCode('invalid_clock'));
  assert.equal(store.storageLocal, null);
  assert.equal(store.storageSession, null);
  assert.equal(store.storageSync, null);
  assert.equal(store.outbox, null);
});

test('storage failures surface as typed storage errors', async () => {
  const local = createFakeStorageArea();
  const store = new JobStore({ storageLocal: local, now: () => 1 });
  await store.saveJob({ id: 'ok' });

  const savedGet = local.get;
  local.get = () => Promise.reject(new Error('read boom'));
  await assert.rejects(
    store.getJob('ok'),
    (error) => error.code === 'storage_read_failed' && error.cause.cause.message === 'read boom',
  );
  local.get = savedGet;

  const savedSet = local.set;
  local.set = () => Promise.reject(new Error('write boom'));
  await assert.rejects(
    store.saveJob({ id: 'ok2' }),
    (error) => error.code === 'storage_write_failed' && error.cause.cause.message === 'write boom',
  );
  local.set = savedSet;

  const savedRemove = local.remove;
  local.remove = () => Promise.reject(new Error('remove boom'));
  await assert.rejects(
    store.deleteJob('ok'),
    (error) => error.code === 'storage_remove_failed' && error.cause.cause.message === 'remove boom',
  );
  local.remove = savedRemove;

  const savedGetAgain = local.get;
  local.get = undefined;
  await assert.rejects(store.getJob('ok'), hasCode('storage_unavailable'));
  local.get = savedGetAgain;
});

test('callback-style storage works and runtime.lastError becomes storage_failed', async () => {
  const local = createFakeStorageArea({ style: 'callback' });
  const session = createFakeStorageArea({ style: 'callback' });
  const sync = createFakeStorageArea({ style: 'callback' });
  const store = new JobStore({
    storageLocal: local,
    storageSession: session,
    storageSync: sync,
    now: () => 1,
  });

  await store.saveJob({ id: 'cb', state: 'running' });
  assert.equal((await store.getJob('cb')).state, 'running');
  await store.setSessionState('s', 1);
  assert.equal(await store.getSessionState('s'), 1);
  await store.saveSettings({ a: 1 });
  assert.deepEqual(await store.getSettings(), { a: 1 });

  const hadChrome = 'chrome' in globalThis;
  const previousChrome = globalThis.chrome;
  const savedSet = local.set;
  local.set = (items, callback) => {
    queueMicrotask(() => {
      globalThis.chrome = { runtime: { lastError: { message: 'quota exceeded' } } };
      callback();
      if (hadChrome) globalThis.chrome = previousChrome;
      else delete globalThis.chrome;
    });
  };
  try {
    await assert.rejects(
      store.saveJob({ id: 'cb2' }),
      (error) =>
        error.code === 'storage_write_failed' && error.cause.message === 'quota exceeded',
    );
  } finally {
    local.set = savedSet;
    if (hadChrome) globalThis.chrome = previousChrome;
    else delete globalThis.chrome;
  }
});

/* -------------------------------------------------------------------------- */
/* JobStore: settings and session state                                       */
/* -------------------------------------------------------------------------- */

test('settings live in storage.sync and merge patches', async () => {
  const sync = createFakeStorageArea({ style: 'callback' });
  const store = new JobStore({ storageSync: sync, now: () => 1 });

  assert.deepEqual(await store.getSettings({ theme: 'light', n: 1 }), { theme: 'light', n: 1 });
  assert.deepEqual(await store.saveSettings({ theme: 'dark' }), { theme: 'dark' });
  assert.deepEqual(await store.saveSettings({ lang: 'en' }), { theme: 'dark', lang: 'en' });
  assert.deepEqual(await store.getSettings({ theme: 'light' }), { theme: 'dark', lang: 'en' });
  assert.deepEqual(await store.saveSettings({ lang: 'fr' }, { merge: false }), { lang: 'fr' });
  assert.deepEqual(sync.snapshot(), { [SETTINGS_KEY]: { lang: 'fr' } });

  await store.clearSettings();
  assert.deepEqual(sync.snapshot(), {});
  assert.deepEqual(await store.getSettings({ fallback: true }), { fallback: true });

  await sync.set({ [SETTINGS_KEY]: 'garbage' });
  assert.deepEqual(await store.getSettings({ safe: 1 }), { safe: 1 }, 'corrupt settings are ignored');
});

test('settings reject secrets, bad shapes and oversized values', async () => {
  const sync = createFakeStorageArea();
  const store = new JobStore({ storageSync: sync, now: () => 1 });

  await assert.rejects(store.saveSettings(null), hasCode('invalid_settings'));
  await assert.rejects(store.saveSettings([1]), hasCode('invalid_settings'));
  await assert.rejects(store.saveSettings({ token: 'abc' }), hasCode('secret_not_storable'));
  await assert.rejects(
    store.saveSettings({ nested: { apiKey: 'abc' } }),
    hasCode('secret_not_storable'),
  );
  await assert.rejects(
    store.saveSettings({ clientSecret: 'x' }),
    hasCode('secret_not_storable'),
  );
  await assert.rejects(
    store.saveSettings({ myToken: 'x' }),
    hasCode('secret_not_storable'),
    'strict suffix matching catches camelCase secret names',
  );
  await assert.rejects(store.saveSettings({ big: 10n }), hasCode('invalid_settings'));

  const tooLarge = await store
    .saveSettings({ blob: 'x'.repeat(64) }, { maxBytes: 10 })
    .catch((error) => error);
  assert.equal(tooLarge.code, 'settings_too_large');
  assert.equal(tooLarge.details.maxBytes, 10);
  assert.ok(tooLarge.details.bytes > 10);

  await assert.rejects(store.getSettings([]), hasCode('invalid_settings'));
  assert.deepEqual(sync.snapshot(), {}, 'nothing invalid was written');
});

test('session state is namespaced, cloned and deletable', async () => {
  const session = createFakeStorageArea({ style: 'callback' });
  const store = new JobStore({ storageSession: session, now: () => 1 });

  assert.deepEqual(await store.setSessionState('lease', { owner: 'a', nested: [1] }), {
    owner: 'a',
    nested: [1],
  });
  assert.deepEqual(session.snapshot(), { [`${SESSION_PREFIX}lease`]: { owner: 'a', nested: [1] } });

  const got = await store.getSessionState('lease');
  assert.deepEqual(got, { owner: 'a', nested: [1] });
  got.owner = 'mutated';
  assert.equal((await store.getSessionState('lease')).owner, 'a');

  assert.deepEqual(await store.getSessionState('missing', { fallback: true }), { fallback: true });
  assert.equal(await store.getSessionState('missing'), null);

  await store.deleteSessionState('lease');
  assert.deepEqual(session.snapshot(), {});

  await assert.rejects(store.setSessionState('', 1), hasCode('invalid_id'));
  await assert.rejects(store.setSessionState('apiKey', 'x'), hasCode('secret_not_storable'));
  await assert.rejects(
    store.setSessionState('k', { nested: { token: 'x' } }),
    hasCode('secret_not_storable'),
  );
  await assert.rejects(store.setSessionState('k', 10n), hasCode('invalid_session_state'));
  await assert.rejects(store.setSessionState('k', undefined), hasCode('invalid_session_state'));
});

/* -------------------------------------------------------------------------- */
/* Journal: IndexedDB-backed                                                  */
/* -------------------------------------------------------------------------- */

test('openJournal creates the version-1 schema and closes on versionchange', async () => {
  const { indexedDBFactory, state } = makeFakeIndexedDB();
  const journal = await openJournal({ indexedDBFactory, now: () => 5 });

  assert.ok(journal instanceof Journal);
  assert.equal(journal.name, JOURNAL_DB_NAME);
  assert.equal(journal.closed, false);
  assert.deepEqual(state.opens, [{ name: JOURNAL_DB_NAME, version: JOURNAL_DB_VERSION }]);

  const db = state.databases.get(JOURNAL_DB_NAME);
  assert.ok(db.objectStoreNames.contains(EVENTS_STORE));
  assert.ok(db.objectStoreNames.contains(PAYLOADS_STORE));
  assert.deepEqual([...db.stores.get(EVENTS_STORE).indexes.keys()].sort(), [
    EVENT_ID_INDEX,
    BY_JOB_INDEX,
  ]);
  assert.deepEqual([...db.stores.get(PAYLOADS_STORE).indexes.keys()], [BY_JOB_INDEX]);

  db.onversionchange();
  assert.equal(db.closed, true);

  journal.close();
  assert.equal(journal.closed, true);
  journal.close();
  assert.equal(journal.closed, true, 'close is idempotent');

  assert.throws(() => new Journal(null), hasCode('invalid_journal'));
  assert.throws(() => new Journal({ transaction() {} }, { now: 5 }), hasCode('invalid_clock'));
});

test('openJournal without IndexedDB rejects with indexeddb_unavailable', async () => {
  await assert.rejects(openJournal({ indexedDBFactory: null }), hasCode('indexeddb_unavailable'));
  await assert.rejects(openJournal({ indexedDBFactory: {} }), hasCode('indexeddb_unavailable'));
  await assert.rejects(
    openJournal({ indexedDBFactory: makeFakeIndexedDB().indexedDBFactory, now: 5 }),
    hasCode('invalid_clock'),
  );

  const store = new JobStore({
    storageLocal: createFakeStorageArea(),
    indexedDBFactory: null,
    now: () => 1,
  });
  await assert.rejects(store.getJournal(), hasCode('indexeddb_unavailable'));
  await assert.rejects(store.appendEvent({ jobId: 'j', seq: 1 }), hasCode('indexeddb_unavailable'));
  await assert.rejects(store.getEvents('j'), hasCode('indexeddb_unavailable'));
});

test('openJournal maps factory failures to typed errors', async () => {
  const throwing = {
    open() {
      throw new Error('open boom');
    },
  };
  await assert.rejects(openJournal({ indexedDBFactory: throwing }), hasCode('indexeddb_open_failed'));

  const errored = makeFakeIndexedDB({ openError: new Error('db boom') });
  await assert.rejects(
    openJournal({ indexedDBFactory: errored.indexedDBFactory }),
    (error) => error.code === 'indexeddb_open_failed' && error.cause.message === 'db boom',
  );

  const blocked = makeFakeIndexedDB({ blocked: true });
  await assert.rejects(
    openJournal({ indexedDBFactory: blocked.indexedDBFactory }),
    hasCode('indexeddb_blocked'),
  );

  const missing = makeFakeIndexedDB({ skipUpgrade: true });
  await assert.rejects(
    openJournal({ indexedDBFactory: missing.indexedDBFactory }),
    hasCode('indexeddb_schema_missing'),
  );
});

test('Journal dedupes by [jobId, seq] and eventId and reads events in key order', async () => {
  const { indexedDBFactory } = makeFakeIndexedDB();
  const journal = await openJournal({ indexedDBFactory, now: () => 1000 });

  const outcomes = await journal.appendEvents([
    { jobId: 'j1', seq: 2, eventId: 'e2', type: 'a' },
    { jobId: 'j1', seq: 1, eventId: 'e1', type: 'b' },
    { jobId: 'j1', seq: 2, eventId: 'e3' },
    { jobId: 'j1', seq: 3, eventId: 'e1' },
    { jobId: 'j2', seq: 1, eventId: 'e4' },
  ]);
  assert.deepEqual(
    outcomes.map((outcome) => outcome.status),
    ['appended', 'appended', 'duplicate', 'duplicate', 'appended'],
  );
  assert.deepEqual(
    outcomes.map((outcome) => outcome.reason),
    [undefined, undefined, 'batch_seq', 'batch_event_id', undefined],
  );
  assert.deepEqual(outcomes[0], { status: 'appended', jobId: 'j1', seq: 2, eventId: 'e2' });

  assert.equal((await journal.appendEvent({ jobId: 'j1', seq: 2, eventId: 'e9' })).reason, 'seq');
  assert.equal(
    (await journal.appendEvent({ jobId: 'j1', seq: 4, eventId: 'e2' })).reason,
    'event_id',
  );
  assert.equal(
    (await journal.appendEvent({ jobId: 'j3', seq: 5, eventId: 'e5' })).status,
    'appended',
  );

  const rows = await journal.getEvents('j1');
  assert.deepEqual(rows.map((row) => row.seq), [1, 2]);
  assert.equal(rows[0].recordedAt, 1000);
  assert.deepEqual(
    (await journal.getEvents('j1', { afterSeq: 1 })).map((row) => row.seq),
    [2],
  );
  assert.deepEqual(
    (await journal.getEvents('j1', { limit: 1 })).map((row) => row.seq),
    [1],
  );
  assert.deepEqual(
    (await journal.getEvents('j2')).map((row) => row.seq),
    [1],
  );

  const event = await journal.getEvent('j1', 2);
  assert.equal(event.type, 'a');
  assert.equal(await journal.getEvent('j1', 99), null);
  assert.equal(await journal.countEvents('j1'), 2);
  assert.equal(await journal.countEvents('j3'), 1);
});

test('Journal payloads are per-job and pruneJob removes events and payloads', async () => {
  // rawReads lets a corrupt (non-cloneable) payload reach the store's own guard.
  const { indexedDBFactory, state } = makeFakeIndexedDB({ rawReads: true });
  let now = 1000;
  const journal = await openJournal({ indexedDBFactory, now: () => now });

  await journal.appendEvents([
    { jobId: 'j1', seq: 1 },
    { jobId: 'j1', seq: 2 },
    { jobId: 'j2', seq: 1 },
  ]);
  await journal.putPayload('j1', 'answer', { text: 'hi' });
  now = 2000;
  const meta = await journal.putPayload('j1', 2, [1, 2]);
  assert.deepEqual(meta, { jobId: 'j1', key: 2, updatedAt: 2000 });
  assert.deepEqual(await journal.getPayload('j1', 'answer'), { text: 'hi' });
  assert.deepEqual(await journal.getPayload('j1', 2), [1, 2]);
  assert.equal(await journal.getPayload('j1', 'missing'), null);

  await journal.putPayload('j1', 'answer', { text: 'replaced' });
  assert.deepEqual(await journal.getPayload('j1', 'answer'), { text: 'replaced' });

  // A corrupt payload record surfaces as a typed invalid_payload error.
  const db = state.databases.get(JOURNAL_DB_NAME);
  const [entry] = [...db.stores.get(PAYLOADS_STORE).records.values()];
  entry.value.value = () => {};
  await assert.rejects(journal.getPayload(entry.value.jobId, entry.value.key), hasCode('invalid_payload'));

  const pruned = await journal.pruneJob('j1');
  assert.deepEqual(pruned, { jobId: 'j1', events: 2, payloads: 2 });
  assert.deepEqual(await journal.getEvents('j1'), []);
  assert.equal(await journal.getPayload('j1', 'answer'), null);
  assert.equal(await journal.countEvents('j2'), 1);
  assert.deepEqual(await journal.pruneJob('j1'), { jobId: 'j1', events: 0, payloads: 0 });

  await assert.rejects(journal.putPayload('j1', 'token', 'x'), hasCode('secret_not_storable'));
  await assert.rejects(journal.putPayload('j1', {}, 'x'), hasCode('invalid_key'));
  await assert.rejects(journal.putPayload('j1', 'fn', () => {}), hasCode('invalid_payload'));
  await assert.rejects(journal.getEvents(''), hasCode('invalid_id'));
  await assert.rejects(journal.getEvents('j1', { limit: -1 }), hasCode('invalid_limit'));
});

test('Journal maps IndexedDB request failures to typed journal errors', async () => {
  const writeFault = makeFakeIndexedDB({ failAdd: new Error('add boom') });
  const writeJournal = await openJournal({ indexedDBFactory: writeFault.indexedDBFactory });
  await assert.rejects(
    writeJournal.appendEvent({ jobId: 'j', seq: 1 }),
    (error) => error.code === 'journal_write_failed' && error.cause.message === 'add boom',
  );
  writeJournal.close();

  const readFault = makeFakeIndexedDB({ failReads: new Error('read boom') });
  const readJournal = await openJournal({ indexedDBFactory: readFault.indexedDBFactory });
  await assert.rejects(
    readJournal.getEvents('j'),
    (error) => error.code === 'journal_read_failed' && error.cause.message === 'read boom',
  );
  readJournal.close();

  const payloadFault = makeFakeIndexedDB({ failPut: new Error('put boom') });
  const payloadJournal = await openJournal({ indexedDBFactory: payloadFault.indexedDBFactory });
  await assert.rejects(
    payloadJournal.putPayload('j', 'k', 1),
    (error) => error.code === 'journal_write_failed' && error.cause.message === 'put boom',
  );
  payloadJournal.close();

  const keyFault = makeFakeIndexedDB({ failGetKey: new Error('key boom') });
  const keyJournal = await openJournal({ indexedDBFactory: keyFault.indexedDBFactory });
  await assert.rejects(
    keyJournal.appendEvent({ jobId: 'j', seq: 1 }),
    (error) => error.code === 'journal_write_failed',
  );
  keyJournal.close();
});

/* -------------------------------------------------------------------------- */
/* Journal: validation and MemoryJournal                                      */
/* -------------------------------------------------------------------------- */

test('Journal rejects malformed events and secret fields before writing', async () => {
  const journal = createMemoryJournal({ now: () => 7 });

  await assert.rejects(journal.appendEvents('nope'), hasCode('invalid_event'));
  await assert.rejects(journal.appendEvents([null]), hasCode('invalid_event'));
  await assert.rejects(journal.appendEvent({ seq: 1 }), hasCode('invalid_id'));
  await assert.rejects(journal.appendEvent({ jobId: 'j', seq: Number.NaN }), hasCode('invalid_event'));
  await assert.rejects(journal.appendEvent({ jobId: 'j', seq: 1, eventId: '' }), hasCode('invalid_event'));
  await assert.rejects(journal.appendEvent({ jobId: 'j', seq: 1, type: '' }), hasCode('invalid_event'));
  await assert.rejects(journal.appendEvent({ jobId: 'j', seq: 1, token: 'x' }), hasCode('secret_not_storable'));
  assert.deepEqual(await journal.appendEvents([]), []);

  const viaRequest = await journal.appendEvent({ requestId: 'req-9', seq: 1 });
  assert.equal(viaRequest.jobId, 'req-9');
  const stored = await journal.getEvent('req-9', 1);
  assert.equal(stored.recordedAt, 7);
  assert.equal(stored.jobId, 'req-9');

  const closed = createMemoryJournal();
  await closed.close();
  assert.equal(closed.closed, true);
  await assert.rejects(closed.appendEvent({ jobId: 'j', seq: 1 }), hasCode('journal_closed'));
  await assert.rejects(closed.getEvents('j'), hasCode('journal_closed'));
  await assert.rejects(closed.getPayload('j', 'k'), hasCode('journal_closed'));
});

test('MemoryJournal orders mixed seq keys, pages and releases eventIds on prune', async () => {
  const journal = createMemoryJournal({ now: () => 50 });
  assert.ok(journal instanceof MemoryJournal);

  await journal.appendEvents([
    { jobId: 'j', seq: 'b', eventId: 's-b' },
    { jobId: 'j', seq: 10, eventId: 'n-10' },
    { jobId: 'j', seq: 2, eventId: 'n-2' },
  ]);
  const rows = await journal.getEvents('j');
  assert.deepEqual(rows.map((row) => row.seq), [2, 10, 'b']);
  assert.deepEqual(
    (await journal.getEvents('j', { afterSeq: 2 })).map((row) => row.seq),
    [10, 'b'],
  );
  assert.deepEqual(
    (await journal.getEvents('j', { afterSeq: 2, limit: 1 })).map((row) => row.seq),
    [10],
  );
  assert.equal((await journal.getEvent('j', 'b')).eventId, 's-b');
  assert.equal(await journal.countEvents('j'), 3);

  assert.deepEqual(await journal.pruneJob('j'), { jobId: 'j', events: 3, payloads: 0 });
  assert.equal(
    (await journal.appendEvent({ jobId: 'j', seq: 1, eventId: 'n-2' })).status,
    'appended',
    'prune releases the eventId for reuse',
  );

  await journal.putPayload('j', 'p', 1);
  await journal.putPayload('j', 'q', 2);
  assert.equal(await journal.deletePayload('j', 'p'), true);
  assert.equal(await journal.deletePayload('j', 'p'), false);
  assert.deepEqual(await journal.pruneJob('j'), { jobId: 'j', events: 1, payloads: 1 });

  assert.throws(() => createMemoryJournal({ now: 5 }), hasCode('invalid_clock'));
});

/* -------------------------------------------------------------------------- */
/* Outbox                                                                     */
/* -------------------------------------------------------------------------- */

test('Outbox enqueues, lists and marks delivery idempotently', async () => {
  const clock = fakeClock(1000);
  const local = createFakeStorageArea();
  const outbox = createOutbox({ storageLocal: local, now: clock.now });
  assert.ok(outbox instanceof Outbox);

  const first = await outbox.enqueue({ jobId: 'j1', seq: 1, result: { answer: 'a' } });
  assert.equal(first.id, 'result:j1:1');
  assert.equal(first.enqueuedAt, 1000);
  assert.equal(first.deliveredAt, null);
  assert.equal(first.attempts, 0);

  clock.set(1100);
  const explicit = await outbox.enqueue({ id: ' custom ', enqueuedAt: 500, attempts: 3, deliveredAt: 700 });
  assert.equal(explicit.id, 'custom');
  assert.equal(explicit.enqueuedAt, 500);
  assert.equal(explicit.attempts, 3);
  assert.equal(explicit.deliveredAt, 700);

  const byRequest = await outbox.enqueue({ jobId: 'j2', requestId: 'req-2' });
  assert.equal(byRequest.id, 'result:j2:req-2');

  assert.deepEqual(
    (await outbox.list()).map((record) => record.id),
    ['result:j1:1', 'result:j2:req-2'],
  );
  assert.deepEqual(
    (await outbox.list({ includeDelivered: true })).map((record) => record.id),
    ['custom', 'result:j1:1', 'result:j2:req-2'],
  );
  assert.deepEqual(
    (await outbox.list({ limit: 1 })).map((record) => record.id),
    ['result:j1:1'],
  );

  clock.set(2000);
  const delivered = await outbox.markDelivered('result:j1:1', { meta: { ack: 'bridge' } });
  assert.equal(delivered.deliveredAt, 2000);
  assert.deepEqual(delivered.deliveryMeta, { ack: 'bridge' });
  assert.equal(
    local.snapshot()[OUTBOX_INDEX_KEY].entries['result:j1:1'].state,
    'delivered',
  );

  clock.set(3000);
  const again = await outbox.markDelivered('result:j1:1', { meta: { ack: 'second' } });
  assert.equal(again.deliveredAt, 2000, 'the first ack wins');
  assert.deepEqual(again.deliveryMeta, { ack: 'bridge' });
  assert.equal(await outbox.markDelivered('missing'), null);

  assert.deepEqual(await outbox.get('result:j1:1'), delivered);
  assert.equal(await outbox.get('missing'), null);

  assert.equal(await outbox.remove('result:j1:1'), true);
  assert.equal(await outbox.remove('result:j1:1'), false);
  assert.equal(await outbox.get('result:j1:1'), null);

  await local.set({ [`${OUTBOX_PREFIX}corrupt`]: 'not-a-record' });
  const index = local.snapshot()[OUTBOX_INDEX_KEY];
  index.entries.corrupt = { id: 'corrupt' };
  await local.set({ [OUTBOX_INDEX_KEY]: index });
  assert.ok(!(await outbox.list({ includeDelivered: true })).some((record) => record.id === 'corrupt'));

  await assert.rejects(outbox.get(''), hasCode('invalid_id'));
  await assert.rejects(outbox.enqueue({}), hasCode('invalid_id'));
  await assert.rejects(outbox.enqueue('nope'), hasCode('invalid_outbox'));
});

test('Outbox rejects secret fields and unserializable entries', async () => {
  const outbox = createOutbox({ storageLocal: createFakeStorageArea(), now: () => 1 });
  await assert.rejects(outbox.enqueue({ id: 'x', token: 'abc' }), hasCode('secret_not_storable'));
  await assert.rejects(outbox.enqueue({ id: 'x', password: 'p' }), hasCode('secret_not_storable'));
  await assert.rejects(outbox.enqueue({ id: 'x', payload: { big: 10n } }), hasCode('invalid_outbox'));
});

test('Outbox prune drops aged delivered entries and overflow and rebuilds the index', async () => {
  const clock = fakeClock(100_000);
  const local = createFakeStorageArea();
  const outbox = createOutbox({ storageLocal: local, now: clock.now });

  await outbox.enqueue({ id: 'p1', enqueuedAt: 1_000 });
  await outbox.enqueue({ id: 'p2', enqueuedAt: 5_000 });
  await outbox.enqueue({ id: 'd-old', enqueuedAt: 1_500, deliveredAt: 2_000 });
  await outbox.enqueue({ id: 'd-new', enqueuedAt: 1_600, deliveredAt: 90_000 });
  await local.set({ [`${OUTBOX_PREFIX}junk`]: 5, unrelated: 1 });

  const report = await outbox.prune({ maxRecords: 2, maxAgeMs: 10_000 });
  assert.equal(report.scanned, 4);
  assert.deepEqual([...report.removed].sort(), ['d-new', 'd-old']);
  assert.deepEqual([...report.kept].sort(), ['p1', 'p2']);

  const raw = local.snapshot();
  assert.equal(raw[`${OUTBOX_PREFIX}d-old`], undefined);
  assert.equal(raw[`${OUTBOX_PREFIX}d-new`], undefined);
  assert.equal(raw[`${OUTBOX_PREFIX}junk`], 5);
  assert.equal(raw.unrelated, 1);
  assert.deepEqual(Object.keys(raw[OUTBOX_INDEX_KEY].entries).sort(), ['p1', 'p2']);
  assert.equal(raw[OUTBOX_INDEX_KEY].entries.p1.state, 'pending');

  const cleared = await outbox.prune({ maxRecords: 0, maxAgeMs: Infinity });
  assert.deepEqual(cleared.kept, []);
  assert.deepEqual([...cleared.removed].sort(), ['p1', 'p2']);
  assert.deepEqual(local.snapshot()[OUTBOX_INDEX_KEY].entries, {});

  await assert.rejects(outbox.prune({ maxRecords: -1 }), hasCode('invalid_limit'));
  await assert.rejects(outbox.prune({ maxAgeMs: Number.NaN }), hasCode('invalid_limit'));
});

test('Outbox requires storage.local and JobStore exposes the outbox facade', async () => {
  assert.throws(() => createOutbox({}), hasCode('storage_unavailable'));
  assert.throws(
    () => createOutbox({ storageLocal: createFakeStorageArea(), now: 5 }),
    hasCode('invalid_clock'),
  );

  const local = createFakeStorageArea();
  const store = new JobStore({ storageLocal: local, now: () => 10 });
  assert.ok(store.outbox instanceof Outbox);

  const queued = await store.enqueueOutbox({ id: 'r1', result: 'ok' });
  assert.equal(queued.id, 'r1');
  assert.deepEqual((await store.listOutbox()).map((record) => record.id), ['r1']);
  assert.equal((await store.getOutbox('r1')).result, 'ok');
  assert.equal((await store.markDelivered('r1')).deliveredAt, 10);
  assert.equal(await store.deleteOutbox('r1'), true);
  assert.deepEqual(await store.pruneOutbox(), { scanned: 0, removed: [], kept: [] });
});

/* -------------------------------------------------------------------------- */
/* JobStore: journal facade                                                   */
/* -------------------------------------------------------------------------- */

test('JobStore opens the journal lazily, reuses it and closes only owned journals', async () => {
  const local = createFakeStorageArea();
  const injected = createMemoryJournal();
  const withInjected = new JobStore({ storageLocal: local, journal: injected });
  assert.equal(withInjected.journal, injected);
  assert.equal(await withInjected.getJournal(), injected);
  await withInjected.appendEvent({ jobId: 'j', seq: 1 });
  assert.equal(await withInjected.countEvents('j'), 1);
  await withInjected.close();
  assert.equal(injected.closed, false, 'an injected journal belongs to the caller');

  const { indexedDBFactory, state } = makeFakeIndexedDB();
  const store = new JobStore({ storageLocal: local, indexedDBFactory, now: () => 1 });
  const first = await store.getJournal();
  const second = await store.getJournal();
  assert.equal(first, second);
  assert.equal(state.opens.length, 1);
  await store.appendEvent({ jobId: 'j2', seq: 1 });
  assert.equal(await store.countEvents('j2'), 1);

  await store.close();
  assert.equal(first.closed, true);
  const reopened = await store.getJournal();
  assert.notEqual(reopened, first);
  assert.equal(state.opens.length, 2);
  await store.close();
  assert.equal(reopened.closed, true);
});
