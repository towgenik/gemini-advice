// gemini-advice durable storage: job records, event journal, payloads, outbox.
//
// The MV3 service worker is the single writer of durable state:
// - storage.local: job snapshots (`job:<id>`) plus an index, outbox results
// - storage.session: ephemeral leases/presence (`session:<key>`)
// - storage.sync: tiny settings only (`settings`)
// - IndexedDB `journal` (version 1): `events` keyed by [jobId, seq] and
//   `payloads` keyed by [jobId, key], used for transcripts/spill and dedupe
//
// Rules enforced here:
// - No bridge token or secret is ever persisted. Secret-looking keys are
//   rejected anywhere in a persisted value with a typed `secret_not_storable`
//   error (deep, cycle-safe traversal).
// - No network access, no telemetry, no timers. Every operation is async and
//   a storage failure surfaces as a typed StoreError, never a hang.
// - Index read-modify-write updates are serialized per storage area, so
//   concurrent writers cannot drop each other's index entries.
// - Access levels are set best-effort to TRUSTED_CONTEXTS when the API exists.
// - IndexedDB is not faked implicitly: when it is absent, journal operations
//   reject with `indexeddb_unavailable`. Tests can inject a fake factory or an
//   explicit memory journal (`createMemoryJournal`) instead.
//
// API summary:
//   createJobStore({storageLocal, storageSession, storageSync,
//                   indexedDBFactory, now, journal}) -> JobStore
//   createOutbox({storageLocal, now}) -> Outbox
//   openJournal({indexedDBFactory, name, version, now}) -> Promise<Journal>
//   createMemoryJournal({now}) -> MemoryJournal
//   setStorageAccessLevel({storageLocal, storageSession, level}) -> report
//   resolveExtensionApi(scope?) / resolveStorageAreas({...})

export const STORE_SCHEMA_VERSION = 1;
export const JOURNAL_DB_NAME = 'journal';
export const JOURNAL_DB_VERSION = 1;
export const DEFAULT_SETTINGS_MAX_BYTES = 7168;

export const JOB_PREFIX = 'job:';
export const JOB_INDEX_KEY = 'jobs:index';
export const OUTBOX_PREFIX = 'outbox:';
export const OUTBOX_INDEX_KEY = 'outboxes:index';
export const SETTINGS_KEY = 'settings';
export const SESSION_PREFIX = 'session:';

export const EVENTS_STORE = 'events';
export const PAYLOADS_STORE = 'payloads';
export const BY_JOB_INDEX = 'byJob';
export const EVENT_ID_INDEX = 'byEventId';

const INDEX_VERSION = 1;
const DEFAULT_JOB_MAX_RECORDS = 500;
const DEFAULT_JOB_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_OUTBOX_MAX_RECORDS = 200;
const DEFAULT_OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Job states that mean the job is finished. Kept aligned with protocol STATES
 * but local to this module so storage has no import cycle. `partial` is
 * terminal (a stopped answer), while `requires_action`, `parked`, `ambiguous`
 * and `generating` states stay listable as active.
 */
export const TERMINAL_JOB_STATES = Object.freeze([
  'complete',
  'completed',
  'partial',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'timed_out',
  'timeout',
  'expired',
  'lost',
  'done',
]);

/** True when `state` is a terminal job state. */
export function isTerminalJobState(state, states = TERMINAL_JOB_STATES) {
  if (typeof state !== 'string') return false;
  return states instanceof Set ? states.has(state) : states.includes(state);
}

/**
 * Typed storage error. `code` is stable for callers; `cause` carries the
 * underlying API/IndexedDB error and `details` adds context.
 */
export class StoreError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.details !== undefined) this.details = options.details;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainObject(value) {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeId(value, label = 'id') {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new StoreError('invalid_id', `${label} must be a non-empty string`);
  }
  const id = value.trim();
  if (id.length > 200) {
    throw new StoreError('invalid_id', `${label} is too long (max 200 characters)`);
  }
  return id;
}

function normalizeMaxRecords(value, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new StoreError('invalid_limit', 'maxRecords must be a non-negative integer');
  }
  return value;
}

function normalizeMaxAge(value, fallback) {
  if (value === undefined) return fallback;
  if (value === Infinity) return Infinity;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new StoreError('invalid_limit', 'maxAgeMs must be a non-negative finite number or Infinity');
  }
  return value;
}

function normalizeLimit(value) {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw new StoreError('invalid_limit', 'limit must be a non-negative integer');
  }
  return value;
}

function cloneValue(value) {
  if (value === undefined) return undefined;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fall through to the JSON form below.
    }
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function clonePayload(value) {
  if (value === undefined) return undefined;
  if (typeof structuredClone !== 'function') return value;
  try {
    return structuredClone(value);
  } catch (cause) {
    throw new StoreError('invalid_payload', 'payload must be structured-cloneable', { cause });
  }
}

function jsonText(value, code, message) {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error('value is not JSON serializable');
    return text;
  } catch (cause) {
    throw new StoreError(code, message, { cause });
  }
}

function utf8ByteLength(text) {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).byteLength;
  return text.length;
}

// ---------------------------------------------------------------------------
// Secret guard: a bridge token must never reach storage.
// ---------------------------------------------------------------------------

const SECRET_KEY_NAMES = new Set([
  'token',
  'bridgetoken',
  'pairingtoken',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'sessiontoken',
  'bearertoken',
  'csrftoken',
  'secret',
  'clientsecret',
  'password',
  'credential',
  'credentials',
  'authorization',
  'apikey',
  'privatekey',
  'cookie',
  'cookies',
  'setcookie',
  'sessioncookie',
]);

function secretKeyName(key, strict) {
  const normalized = String(key)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (SECRET_KEY_NAMES.has(normalized)) return normalized;
  if (strict && /(token|secret|password|credential|apikey|privatekey)$/.test(normalized)) {
    return normalized;
  }
  return null;
}

function secretFieldError(label, field) {
  return new StoreError(
    'secret_not_storable',
    `${label} must not contain a bridge token or secret field (${field})`,
    { details: { field } },
  );
}

/**
 * Reject secret-bearing keys anywhere in a value before it is persisted.
 * Traversal is deep by default (nested objects, arrays, Map keys/values and
 * Set members), cycle-safe, and has no depth cut-off that could hide a nested
 * token. Callers that only mean to check a key name can pass `deep: false`.
 */
function assertNoSecretKeys(
  value,
  { label = 'value', deep = true, strict = false, seen = null } = {},
) {
  if (value === null || typeof value !== 'object') return;
  const visited = seen ?? new WeakSet();
  if (visited.has(value)) return;
  visited.add(value);

  if (value instanceof Map) {
    for (const [key, item] of value) {
      if (secretKeyName(key, strict)) throw secretFieldError(label, String(key));
      if (deep) {
        assertNoSecretKeys(item, {
          label: `${label}.${String(key)}`,
          deep,
          strict,
          seen: visited,
        });
      }
    }
    return;
  }
  if (value instanceof Set) {
    if (!deep) return;
    let index = 0;
    for (const item of value) {
      assertNoSecretKeys(item, {
        label: `${label}[${index}]`,
        deep,
        strict,
        seen: visited,
      });
      index += 1;
    }
    return;
  }

  const array = Array.isArray(value);
  for (const key of Object.keys(value)) {
    if (!array && secretKeyName(key, strict)) throw secretFieldError(label, key);
    if (!deep) continue;
    assertNoSecretKeys(value[key], {
      label: array ? `${label}[${key}]` : `${label}.${key}`,
      deep,
      strict,
      seen: visited,
    });
  }
}

// ---------------------------------------------------------------------------
// Extension API resolution and promise/callback storage calls
// ---------------------------------------------------------------------------

/** `globalThis.browser ?? globalThis.chrome`, or null outside an extension. */
export function resolveExtensionApi(scope = globalThis) {
  return scope.browser ?? scope.chrome ?? null;
}

/**
 * Resolve storage areas, preferring explicit injections (tests, alternate
 * contexts) and falling back to the extension API.
 */
export function resolveStorageAreas(
  { storageLocal, storageSession, storageSync, scope = globalThis } = {},
) {
  const storage = resolveExtensionApi(scope)?.storage ?? null;
  return {
    storageLocal: storageLocal ?? storage?.local ?? null,
    storageSession: storageSession ?? storage?.session ?? null,
    storageSync: storageSync ?? storage?.sync ?? null,
  };
}

function readRuntimeLastError() {
  const api = resolveExtensionApi();
  return api?.runtime?.lastError ?? null;
}

/**
 * Call a storage-area method that may be promise-based (Firefox, Chrome MV3)
 * or callback-based (older Chrome). Extra callback arguments are ignored by
 * promise implementations.
 */
function callStorageArea(area, method, ...args) {
  if (!area || typeof area[method] !== 'function') {
    return Promise.reject(
      new StoreError('storage_unavailable', `storage.${method} is unavailable in this context`),
    );
  }
  return new Promise((resolve, reject) => {
    const callback = (result) => {
      const lastError = readRuntimeLastError();
      if (lastError) {
        reject(
          new StoreError('storage_failed', lastError.message ?? String(lastError), {
            cause: lastError,
          }),
        );
      } else {
        resolve(result);
      }
    };

    let returned;
    try {
      returned = area[method](...args, callback);
    } catch (cause) {
      reject(new StoreError('storage_failed', `storage.${method} threw`, { cause }));
      return;
    }

    if (returned && typeof returned.then === 'function') {
      returned.then(resolve, (cause) =>
        reject(new StoreError('storage_failed', `storage.${method} failed`, { cause })),
      );
    }
  });
}

/**
 * Never stack StoreError causes: an underlying API error stays at most one
 * StoreError layer deep. A matching code (or a missing area) is returned as-is.
 */
function unwrapStoreErrorCause(cause) {
  let current = cause;
  const seen = new Set();
  while (current instanceof StoreError && current.cause instanceof StoreError) {
    if (seen.has(current)) break;
    seen.add(current);
    current = current.cause;
  }
  return current;
}

function wrapStorageError(cause, code, message) {
  if (cause instanceof StoreError) {
    if (cause.code === 'storage_unavailable' || cause.code === code) return cause;
  }
  return new StoreError(code, message, { cause: unwrapStoreErrorCause(cause) });
}

async function storageGet(area, keys, label = 'storage') {
  try {
    const result = await callStorageArea(area, 'get', keys);
    return result ?? {};
  } catch (cause) {
    throw wrapStorageError(cause, 'storage_read_failed', `could not read ${label}`);
  }
}

async function storageSet(area, items, label = 'storage') {
  try {
    await callStorageArea(area, 'set', items);
  } catch (cause) {
    throw wrapStorageError(cause, 'storage_write_failed', `could not write ${label}`);
  }
}

async function storageRemove(area, keys, label = 'storage') {
  try {
    await callStorageArea(area, 'remove', keys);
  } catch (cause) {
    throw wrapStorageError(cause, 'storage_remove_failed', `could not remove ${label}`);
  }
}

// One promise chain per storage area: index updates are read-modify-write and
// MV3 handlers interleave at every await, so concurrent saveJob/enqueue calls
// would otherwise overwrite each other's index entries. The queue is keyed by
// the area object, so every JobStore/Outbox sharing an area shares the chain.
const storageWriteQueues = new WeakMap();

function withStorageLock(area, task) {
  if (!area || (typeof area !== 'object' && typeof area !== 'function')) return task();
  let queue = storageWriteQueues.get(area);
  if (!queue) {
    queue = { tail: Promise.resolve() };
    storageWriteQueues.set(area, queue);
  }
  const run = queue.tail.then(task, task);
  queue.tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Best-effort TRUSTED_CONTEXTS access level for storage.local/session. Never
 * throws; the returned report says which areas accepted it.
 */
export async function setStorageAccessLevel(
  { storageLocal, storageSession, level = 'TRUSTED_CONTEXTS' } = {},
) {
  const normalized =
    level === 'TRUSTED_AND_UNTRUSTED_CONTEXTS' ? level : 'TRUSTED_CONTEXTS';
  const areas = resolveStorageAreas({ storageLocal, storageSession });
  const report = { level: normalized, local: false, session: false, errors: [] };

  for (const [label, area] of [
    ['local', areas.storageLocal],
    ['session', areas.storageSession],
  ]) {
    if (!area || typeof area.setAccessLevel !== 'function') continue;
    try {
      await callStorageArea(area, 'setAccessLevel', { accessLevel: normalized });
      report[label] = true;
    } catch (cause) {
      report.errors.push(
        new StoreError('access_level_failed', `could not set ${label} access level`, {
          cause,
          details: { area: label },
        }),
      );
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// Local index helpers (jobs and outbox share the shape)
// ---------------------------------------------------------------------------

function normalizeIndex(raw) {
  if (raw === null || raw === undefined) {
    return { version: INDEX_VERSION, revision: 0, entries: {} };
  }
  if (Array.isArray(raw)) {
    const entries = {};
    for (const entry of raw) {
      if (isRecord(entry) && typeof entry.id === 'string') entries[entry.id] = { ...entry };
    }
    return { version: INDEX_VERSION, revision: 0, entries };
  }
  if (isRecord(raw)) {
    if (isRecord(raw.entries)) {
      const entries = {};
      for (const [id, entry] of Object.entries(raw.entries)) {
        if (isRecord(entry)) entries[id] = { ...entry, id: typeof entry.id === 'string' ? entry.id : id };
      }
      return {
        version: raw.version ?? INDEX_VERSION,
        revision: Number.isInteger(raw.revision) ? raw.revision : 0,
        entries,
      };
    }
    // Legacy bare map {id: entry}.
    const entries = {};
    for (const [id, entry] of Object.entries(raw)) {
      if (isRecord(entry)) entries[id] = { ...entry, id: typeof entry.id === 'string' ? entry.id : id };
    }
    return { version: INDEX_VERSION, revision: 0, entries };
  }
  return { version: INDEX_VERSION, revision: 0, entries: {} };
}

function indexValue(index) {
  return {
    version: INDEX_VERSION,
    revision: (Number.isInteger(index.revision) ? index.revision : 0) + 1,
    entries: index.entries,
  };
}

async function readIndex(area, indexKey, label) {
  const got = await storageGet(area, indexKey, label);
  return normalizeIndex(got[indexKey]);
}

async function writeIndex(area, indexKey, index, label) {
  const value = indexValue(index);
  await storageSet(area, { [indexKey]: value }, label);
  return value;
}

// ---------------------------------------------------------------------------
// IndexedDB journal
// ---------------------------------------------------------------------------

function normalizeJobId(value) {
  return normalizeId(value, 'jobId');
}

function normalizeSeq(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value !== '') return value;
  throw new StoreError('invalid_event', 'event seq must be a finite number or non-empty string');
}

function normalizeEventId(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value === '') {
    throw new StoreError('invalid_event', 'eventId must be a non-empty string');
  }
  return value;
}

function normalizePayloadKey(value) {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new StoreError('invalid_key', 'payload key must be a non-empty string or finite number');
}

function keyTypeRank(value) {
  if (typeof value === 'number') return 0;
  if (value instanceof Date) return 1;
  if (typeof value === 'string') return 2;
  if (typeof value === 'boolean') return 3;
  if (Array.isArray(value)) return 5;
  return 4;
}

function keyText(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function compareKeys(a, b) {
  const rankA = keyTypeRank(a);
  const rankB = keyTypeRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  const textA = keyText(a);
  const textB = keyText(b);
  return textA < textB ? -1 : textA > textB ? 1 : 0;
}

function encodeKey(parts) {
  return parts
    .map((part) => {
      if (typeof part === 'number') return `n:${part}`;
      if (typeof part === 'string') return `s:${part}`;
      if (part instanceof Date) return `d:${part.getTime()}`;
      return `j:${keyText(part)}`;
    })
    .join('\u0000');
}

function eventKey(record) {
  return [record.jobId, record.seq];
}

function eventOutcome(record, status, reason) {
  const outcome = {
    status,
    jobId: record.jobId,
    seq: record.seq,
    eventId: record.eventId ?? null,
  };
  if (reason !== undefined) outcome.reason = reason;
  return outcome;
}

function prepareEvent(event, now) {
  if (!isRecord(event)) {
    throw new StoreError('invalid_event', 'event must be an object');
  }
  assertNoSecretKeys(event, { label: 'event' });
  const jobId = normalizeJobId(event.jobId ?? event.requestId);
  const seq = normalizeSeq(event.seq);
  const eventId = normalizeEventId(event.eventId);
  if (event.type !== undefined && (typeof event.type !== 'string' || event.type === '')) {
    throw new StoreError('invalid_event', 'event type must be a non-empty string when present');
  }
  const record = { ...event, jobId, seq, recordedAt: event.recordedAt ?? now };
  if (eventId !== undefined) record.eventId = eventId;
  return record;
}

/**
 * IndexedDB-backed event/payload journal. Create it through `openJournal`;
 * the constructor expects an already-open IDBDatabase.
 */
export class Journal {
  #db;
  #now;
  #name;
  #closed = false;
  #monotonicTail = Promise.resolve();

  constructor(db, { now = Date.now, name = JOURNAL_DB_NAME } = {}) {
    if (!db || typeof db.transaction !== 'function') {
      throw new StoreError('invalid_journal', 'Journal requires an open IDBDatabase');
    }
    if (typeof now !== 'function') {
      throw new StoreError('invalid_clock', 'now must be a function returning milliseconds');
    }
    this.#db = db;
    this.#now = now;
    this.#name = name;
    // The browser can close the connection without Journal.close(): a
    // versionchange upgrade or an abnormal connection close. Mark the journal
    // dead so JobStore can reopen it instead of failing forever.
    try {
      db.onversionchange = () => {
        this.#closed = true;
        try {
          db.close();
        } catch {
          // already closed
        }
      };
      db.onclose = () => {
        this.#closed = true;
      };
    } catch {
      // A minimal injected database may reject handler assignment.
    }
  }

  get name() {
    return this.#name;
  }

  get closed() {
    return this.#closed;
  }

  #assertOpen() {
    if (this.#closed) throw new StoreError('journal_closed', 'journal is closed');
  }

  #transaction(storeNames, mode, message) {
    this.#assertOpen();
    try {
      return this.#db.transaction(storeNames, mode);
    } catch (cause) {
      throw new StoreError(
        mode === 'readwrite' ? 'journal_write_failed' : 'journal_read_failed',
        message,
        { cause },
      );
    }
  }

  /**
   * Atomically append events, skipping records whose [jobId, seq] key or
   * eventId already exist (and duplicates inside the same batch). Returns one
   * outcome per input event in input order.
   *
   * With `{ monotonic: true }` an event whose seq is not greater than the
   * job's newest stored seq (or an earlier event in the same batch) is not
   * written; it gets `status: 'duplicate', reason: 'out_of_order'`. Calls are
   * serialized so concurrent monotonic appends cannot both pass the check.
   */
  appendEvents(events, { monotonic = false } = {}) {
    if (!Array.isArray(events)) {
      return Promise.reject(new StoreError('invalid_event', 'events must be an array'));
    }
    let prepared;
    try {
      const now = this.#now();
      prepared = events.map((event) => prepareEvent(event, now));
    } catch (error) {
      return Promise.reject(error);
    }
    if (prepared.length === 0) return Promise.resolve([]);
    if (!monotonic) return this.#appendPrepared(prepared);

    const run = this.#monotonicTail.then(() => this.#appendMonotonic(prepared));
    this.#monotonicTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Newest stored seq for a job, or null when it has no events. */
  async latestSeq(jobId) {
    const rows = await this.getEvents(jobId);
    return rows.length === 0 ? null : rows[rows.length - 1].seq;
  }

  async #appendMonotonic(prepared) {
    const lastByJob = new Map();
    for (const record of prepared) {
      if (lastByJob.has(record.jobId)) continue;
      lastByJob.set(record.jobId, await this.latestSeq(record.jobId));
    }

    const results = new Array(prepared.length);
    const pending = [];
    const pendingIndexes = [];
    prepared.forEach((record, index) => {
      const last = lastByJob.get(record.jobId);
      if (last !== null && last !== undefined && compareKeys(record.seq, last) <= 0) {
        results[index] = eventOutcome(record, 'duplicate', 'out_of_order');
        return;
      }
      lastByJob.set(record.jobId, record.seq);
      pending.push(record);
      pendingIndexes.push(index);
    });

    if (pending.length > 0) {
      const outcomes = await this.#appendPrepared(pending);
      outcomes.forEach((outcome, index) => {
        results[pendingIndexes[index]] = outcome;
      });
    }
    return results;
  }

  #appendPrepared(prepared) {
    return new Promise((resolve, reject) => {
      const tx = this.#transaction(
        [EVENTS_STORE],
        'readwrite',
        'could not open the event journal transaction',
      );
      const store = tx.objectStore(EVENTS_STORE);
      const byEventId = store.index(EVENT_ID_INDEX);
      const results = new Array(prepared.length);
      const batchKeys = new Set();
      const batchEventIds = new Set();
      let failure = null;

      const schedule = (record, index) => {
        const batchKey = encodeKey(eventKey(record));
        if (batchKeys.has(batchKey)) {
          results[index] = eventOutcome(record, 'duplicate', 'batch_seq');
          return;
        }
        batchKeys.add(batchKey);
        if (record.eventId !== undefined) {
          if (batchEventIds.has(record.eventId)) {
            results[index] = eventOutcome(record, 'duplicate', 'batch_event_id');
            return;
          }
          batchEventIds.add(record.eventId);
        }

        let checks = 1;
        let keyExists = false;
        let idExists = false;

        const finish = () => {
          checks -= 1;
          if (checks > 0) return;
          if (keyExists || idExists) {
            results[index] = eventOutcome(
              record,
              'duplicate',
              keyExists ? 'seq' : 'event_id',
            );
            return;
          }
          try {
            store.add(record);
            results[index] = eventOutcome(record, 'appended');
          } catch (cause) {
            failure = cause;
            try {
              tx.abort();
            } catch {
              // transaction already finished
            }
          }
        };

        const keyRequest = store.getKey(eventKey(record));
        keyRequest.onsuccess = () => {
          keyExists = keyRequest.result !== undefined;
          finish();
        };
        keyRequest.onerror = () => {
          failure = keyRequest.error;
        };

        if (record.eventId !== undefined) {
          checks += 1;
          const idRequest = byEventId.getKey(record.eventId);
          idRequest.onsuccess = () => {
            idExists = idRequest.result !== undefined;
            finish();
          };
          idRequest.onerror = () => {
            failure = idRequest.error;
          };
        }
      };

      prepared.forEach((record, index) => schedule(record, index));

      tx.oncomplete = () => resolve(results);
      tx.onerror = () =>
        reject(
          new StoreError('journal_write_failed', 'could not append events', {
            cause: failure ?? tx.error,
          }),
        );
      tx.onabort = () =>
        reject(
          new StoreError('journal_write_failed', 'event append was aborted', {
            cause: failure ?? tx.error,
          }),
        );
    });
  }

  /** Append one event; returns its single outcome object. */
  async appendEvent(event, options) {
    const [outcome] = await this.appendEvents([event], options);
    return outcome;
  }

  /** All events for a job, ordered by seq, optionally paged. */
  getEvents(jobId, { afterSeq, limit } = {}) {
    let id;
    try {
      id = normalizeJobId(jobId);
      normalizeLimit(limit);
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const tx = this.#transaction(
        [EVENTS_STORE],
        'readonly',
        'could not open the event journal transaction',
      );
      const request = tx.objectStore(EVENTS_STORE).index(BY_JOB_INDEX).getAll(id);
      request.onsuccess = () => {
        let rows = request.result ?? [];
        if (afterSeq !== undefined) {
          rows = rows.filter((row) => compareKeys(row.seq, afterSeq) > 0);
        }
        if (limit !== undefined) rows = rows.slice(0, limit);
        resolve(rows.map((row) => cloneValue(row)));
      };
      request.onerror = () =>
        reject(
          new StoreError('journal_read_failed', `could not read events for ${id}`, {
            cause: request.error,
          }),
        );
    });
  }

  getEvent(jobId, seq) {
    let key;
    try {
      key = [normalizeJobId(jobId), normalizeSeq(seq)];
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const tx = this.#transaction(
        [EVENTS_STORE],
        'readonly',
        'could not open the event journal transaction',
      );
      const request = tx.objectStore(EVENTS_STORE).get(key);
      request.onsuccess = () => resolve(request.result === undefined ? null : cloneValue(request.result));
      request.onerror = () =>
        reject(
          new StoreError('journal_read_failed', 'could not read the event', {
            cause: request.error,
          }),
        );
    });
  }

  countEvents(jobId) {
    let id;
    try {
      id = normalizeJobId(jobId);
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const tx = this.#transaction(
        [EVENTS_STORE],
        'readonly',
        'could not open the event journal transaction',
      );
      const request = tx.objectStore(EVENTS_STORE).index(BY_JOB_INDEX).count(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(
          new StoreError('journal_read_failed', 'could not count events', {
            cause: request.error,
          }),
        );
    });
  }

  /** Store one payload value under [jobId, key]. Returns record metadata. */
  putPayload(jobId, key, value) {
    let id;
    let payloadKey;
    try {
      id = normalizeJobId(jobId);
      payloadKey = normalizePayloadKey(key);
      assertNoSecretKeys({ [String(payloadKey)]: true }, { label: 'payload key' });
      assertNoSecretKeys(value, { label: 'payload value' });
    } catch (error) {
      return Promise.reject(error);
    }

    let record;
    try {
      record = { jobId: id, key: payloadKey, value: clonePayload(value), updatedAt: this.#now() };
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const tx = this.#transaction(
        [PAYLOADS_STORE],
        'readwrite',
        'could not open the payload transaction',
      );
      tx.objectStore(PAYLOADS_STORE).put(record);
      tx.oncomplete = () =>
        resolve({ jobId: id, key: payloadKey, updatedAt: record.updatedAt });
      tx.onerror = () =>
        reject(
          new StoreError('journal_write_failed', 'could not store the payload', {
            cause: tx.error,
          }),
        );
      tx.onabort = () =>
        reject(
          new StoreError('journal_write_failed', 'payload write was aborted', {
            cause: tx.error,
          }),
        );
    });
  }

  getPayload(jobId, key) {
    let id;
    let payloadKey;
    try {
      id = normalizeJobId(jobId);
      payloadKey = normalizePayloadKey(key);
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const tx = this.#transaction(
        [PAYLOADS_STORE],
        'readonly',
        'could not open the payload transaction',
      );
      const request = tx.objectStore(PAYLOADS_STORE).get([id, payloadKey]);
      request.onsuccess = () => {
        if (request.result === undefined) {
          resolve(null);
          return;
        }
        try {
          resolve(clonePayload(request.result.value));
        } catch (error) {
          reject(error);
        }
      };
      request.onerror = () =>
        reject(
          new StoreError('journal_read_failed', 'could not read the payload', {
            cause: request.error,
          }),
        );
    });
  }

  /**
   * Delete one payload. Resolves true when it existed and false otherwise,
   * matching MemoryJournal.
   */
  deletePayload(jobId, key) {
    let id;
    let payloadKey;
    try {
      id = normalizeJobId(jobId);
      payloadKey = normalizePayloadKey(key);
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const tx = this.#transaction(
        [PAYLOADS_STORE],
        'readwrite',
        'could not open the payload transaction',
      );
      const store = tx.objectStore(PAYLOADS_STORE);
      let existed = false;
      const request = store.get([id, payloadKey]);
      request.onsuccess = () => {
        existed = request.result !== undefined;
        if (existed) store.delete([id, payloadKey]);
      };
      tx.oncomplete = () => resolve(existed);
      tx.onerror = () =>
        reject(
          new StoreError('journal_write_failed', 'could not delete the payload', {
            cause: tx.error,
          }),
        );
      tx.onabort = () =>
        reject(
          new StoreError('journal_write_failed', 'payload delete was aborted', {
            cause: tx.error,
          }),
        );
    });
  }

  /** Delete every event and payload belonging to a job. */
  pruneJob(jobId) {
    let id;
    try {
      id = normalizeJobId(jobId);
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const tx = this.#transaction(
        [EVENTS_STORE, PAYLOADS_STORE],
        'readwrite',
        'could not open the journal prune transaction',
      );
      let eventsDeleted = 0;
      let payloadsDeleted = 0;

      const eventCursor = tx.objectStore(EVENTS_STORE).index(BY_JOB_INDEX).openCursor(id);
      eventCursor.onsuccess = () => {
        const cursor = eventCursor.result;
        if (!cursor) return;
        eventsDeleted += 1;
        cursor.delete();
        cursor.continue();
      };

      const payloadCursor = tx.objectStore(PAYLOADS_STORE).index(BY_JOB_INDEX).openCursor(id);
      payloadCursor.onsuccess = () => {
        const cursor = payloadCursor.result;
        if (!cursor) return;
        payloadsDeleted += 1;
        cursor.delete();
        cursor.continue();
      };

      tx.oncomplete = () => resolve({ jobId: id, events: eventsDeleted, payloads: payloadsDeleted });
      tx.onerror = () =>
        reject(
          new StoreError('journal_write_failed', 'could not prune the job journal', {
            cause: tx.error,
          }),
        );
      tx.onabort = () =>
        reject(
          new StoreError('journal_write_failed', 'journal prune was aborted', {
            cause: tx.error,
          }),
        );
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.close();
    } catch {
      // already closed
    }
  }
}

/**
 * Open (or create) the version-1 `journal` database. Rejects with
 * `indexeddb_unavailable` when the context has no IndexedDB rather than
 * pretending to persist in memory.
 */
export function openJournal({
  indexedDBFactory = globalThis.indexedDB,
  name = JOURNAL_DB_NAME,
  version = JOURNAL_DB_VERSION,
  now = Date.now,
} = {}) {
  const factory = indexedDBFactory ?? null;
  if (!factory || typeof factory.open !== 'function') {
    return Promise.reject(
      new StoreError('indexeddb_unavailable', 'IndexedDB is not available in this context'),
    );
  }
  if (typeof now !== 'function') {
    return Promise.reject(new StoreError('invalid_clock', 'now must be a function'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let request;
    try {
      request = factory.open(name, version);
    } catch (cause) {
      reject(
        new StoreError('indexeddb_open_failed', `could not open IndexedDB ${name}`, { cause }),
      );
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      const tx = request.transaction;

      if (!db.objectStoreNames.contains(EVENTS_STORE)) {
        const events = db.createObjectStore(EVENTS_STORE, { keyPath: ['jobId', 'seq'] });
        events.createIndex(BY_JOB_INDEX, 'jobId', { unique: false });
        events.createIndex(EVENT_ID_INDEX, 'eventId', { unique: false });
      } else if (tx) {
        const events = tx.objectStore(EVENTS_STORE);
        if (!events.indexNames.contains(BY_JOB_INDEX)) {
          events.createIndex(BY_JOB_INDEX, 'jobId', { unique: false });
        }
        if (!events.indexNames.contains(EVENT_ID_INDEX)) {
          events.createIndex(EVENT_ID_INDEX, 'eventId', { unique: false });
        }
      }

      if (!db.objectStoreNames.contains(PAYLOADS_STORE)) {
        const payloads = db.createObjectStore(PAYLOADS_STORE, { keyPath: ['jobId', 'key'] });
        payloads.createIndex(BY_JOB_INDEX, 'jobId', { unique: false });
      } else if (tx) {
        const payloads = tx.objectStore(PAYLOADS_STORE);
        if (!payloads.indexNames.contains(BY_JOB_INDEX)) {
          payloads.createIndex(BY_JOB_INDEX, 'jobId', { unique: false });
        }
      }
    };

    request.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(
        new StoreError(
          'indexeddb_blocked',
          `IndexedDB upgrade for ${name} is blocked by another connection`,
        ),
      );
    };

    request.onerror = () => {
      if (settled) return;
      settled = true;
      reject(
        new StoreError('indexeddb_open_failed', `could not open IndexedDB ${name}`, {
          cause: request.error,
        }),
      );
    };

    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      try {
        if (
          !db.objectStoreNames.contains(EVENTS_STORE) ||
          !db.objectStoreNames.contains(PAYLOADS_STORE)
        ) {
          db.close();
          reject(
            new StoreError(
              'indexeddb_schema_missing',
              `IndexedDB ${name} is missing required object stores`,
            ),
          );
          return;
        }
        resolve(new Journal(db, { now, name }));
      } catch (cause) {
        db.close();
        reject(
          new StoreError('indexeddb_open_failed', `could not initialise IndexedDB ${name}`, {
            cause,
          }),
        );
      }
    };
  });
}

// ---------------------------------------------------------------------------
// Explicit in-memory journal (tests and injected fakes only)
// ---------------------------------------------------------------------------

/**
 * Memory journal with the same contract as Journal. Only created when a caller
 * explicitly asks for it; absence of IndexedDB never falls back silently.
 */
export class MemoryJournal {
  #events = new Map();
  #eventIds = new Map();
  #payloads = new Map();
  #now;
  #closed = false;

  constructor({ now = Date.now } = {}) {
    if (typeof now !== 'function') {
      throw new StoreError('invalid_clock', 'now must be a function returning milliseconds');
    }
    this.#now = now;
  }

  get closed() {
    return this.#closed;
  }

  #assertOpen() {
    if (this.#closed) throw new StoreError('journal_closed', 'journal is closed');
  }

  async appendEvents(events, { monotonic = false } = {}) {
    this.#assertOpen();
    if (!Array.isArray(events)) {
      throw new StoreError('invalid_event', 'events must be an array');
    }
    const now = this.#now();
    const prepared = events.map((event) => prepareEvent(event, now));
    const results = [];
    const batchKeys = new Set();
    const batchEventIds = new Set();
    const lastByJob = new Map();

    for (const record of prepared) {
      if (monotonic && !lastByJob.has(record.jobId)) {
        lastByJob.set(record.jobId, this.#latestSeq(record.jobId));
      }
      const key = encodeKey(eventKey(record));
      if (batchKeys.has(key)) {
        results.push(eventOutcome(record, 'duplicate', 'batch_seq'));
        continue;
      }
      if (this.#events.has(key)) {
        results.push(eventOutcome(record, 'duplicate', 'seq'));
        continue;
      }
      if (record.eventId !== undefined && batchEventIds.has(record.eventId)) {
        results.push(eventOutcome(record, 'duplicate', 'batch_event_id'));
        continue;
      }
      if (record.eventId !== undefined && this.#eventIds.has(record.eventId)) {
        results.push(eventOutcome(record, 'duplicate', 'event_id'));
        continue;
      }
      if (monotonic) {
        const last = lastByJob.get(record.jobId);
        if (last !== null && last !== undefined && compareKeys(record.seq, last) <= 0) {
          results.push(eventOutcome(record, 'duplicate', 'out_of_order'));
          continue;
        }
        lastByJob.set(record.jobId, record.seq);
      }
      batchKeys.add(key);
      if (record.eventId !== undefined) batchEventIds.add(record.eventId);
      // Store a copy: a caller mutating nested fields afterwards must not be
      // able to plant a secret past the guard.
      this.#events.set(key, cloneValue(record));
      if (record.eventId !== undefined) this.#eventIds.set(record.eventId, key);
      results.push(eventOutcome(record, 'appended'));
    }
    return results;
  }

  async appendEvent(event, options) {
    const [outcome] = await this.appendEvents([event], options);
    return outcome;
  }

  #latestSeq(jobId) {
    let latest = null;
    for (const record of this.#events.values()) {
      if (record.jobId !== jobId) continue;
      if (latest === null || compareKeys(record.seq, latest) > 0) latest = record.seq;
    }
    return latest;
  }

  /** Newest stored seq for a job, or null when it has no events. */
  async latestSeq(jobId) {
    this.#assertOpen();
    return this.#latestSeq(normalizeJobId(jobId));
  }

  async getEvents(jobId, { afterSeq, limit } = {}) {
    this.#assertOpen();
    const id = normalizeJobId(jobId);
    const max = normalizeLimit(limit);
    let rows = [...this.#events.values()]
      .filter((row) => row.jobId === id)
      .sort((a, b) => compareKeys(a.seq, b.seq));
    if (afterSeq !== undefined) rows = rows.filter((row) => compareKeys(row.seq, afterSeq) > 0);
    if (max !== undefined) rows = rows.slice(0, max);
    return rows.map((row) => cloneValue(row));
  }

  async getEvent(jobId, seq) {
    this.#assertOpen();
    const key = encodeKey([normalizeJobId(jobId), normalizeSeq(seq)]);
    const record = this.#events.get(key);
    return record === undefined ? null : cloneValue(record);
  }

  async countEvents(jobId) {
    this.#assertOpen();
    const id = normalizeJobId(jobId);
    let count = 0;
    for (const record of this.#events.values()) if (record.jobId === id) count += 1;
    return count;
  }

  async putPayload(jobId, key, value) {
    this.#assertOpen();
    const id = normalizeJobId(jobId);
    const payloadKey = normalizePayloadKey(key);
    assertNoSecretKeys({ [String(payloadKey)]: true }, { label: 'payload key' });
    assertNoSecretKeys(value, { label: 'payload value' });
    const record = { value: clonePayload(value), updatedAt: this.#now() };
    let bucket = this.#payloads.get(id);
    if (!bucket) {
      bucket = new Map();
      this.#payloads.set(id, bucket);
    }
    bucket.set(payloadKey, record);
    return { jobId: id, key: payloadKey, updatedAt: record.updatedAt };
  }

  async getPayload(jobId, key) {
    this.#assertOpen();
    const id = normalizeJobId(jobId);
    const payloadKey = normalizePayloadKey(key);
    const record = this.#payloads.get(id)?.get(payloadKey);
    return record === undefined ? null : clonePayload(record.value);
  }

  async deletePayload(jobId, key) {
    this.#assertOpen();
    const id = normalizeJobId(jobId);
    const payloadKey = normalizePayloadKey(key);
    return this.#payloads.get(id)?.delete(payloadKey) ?? false;
  }

  async pruneJob(jobId) {
    this.#assertOpen();
    const id = normalizeJobId(jobId);
    let events = 0;
    for (const [key, record] of [...this.#events]) {
      if (record.jobId !== id) continue;
      this.#events.delete(key);
      if (record.eventId !== undefined) this.#eventIds.delete(record.eventId);
      events += 1;
    }
    const bucket = this.#payloads.get(id);
    const payloads = bucket?.size ?? 0;
    this.#payloads.delete(id);
    return { jobId: id, events, payloads };
  }

  async close() {
    this.#closed = true;
    this.#events.clear();
    this.#eventIds.clear();
    this.#payloads.clear();
  }
}

export function createMemoryJournal({ now = Date.now } = {}) {
  return new MemoryJournal({ now });
}

// ---------------------------------------------------------------------------
// Outbox: terminal results waiting for bridge delivery
// ---------------------------------------------------------------------------

function outboxId(entry) {
  if (typeof entry.id === 'string' && entry.id.trim() !== '') return entry.id.trim();
  const parts = [];
  if (entry.jobId !== undefined) parts.push(String(entry.jobId));
  if (entry.seq !== undefined && entry.seq !== null) parts.push(String(entry.seq));
  else if (entry.requestId !== undefined) parts.push(String(entry.requestId));
  if (parts.length > 0) return `result:${parts.join(':')}`;
  throw new StoreError('invalid_id', 'outbox entry needs id, jobId+seq, or jobId+requestId');
}

function outboxIndexEntry(record) {
  return {
    id: record.id,
    jobId: record.jobId ?? null,
    requestId: record.requestId ?? null,
    seq: Number.isFinite(record.seq) ? record.seq : null,
    state: record.deliveredAt === null || record.deliveredAt === undefined ? 'pending' : 'delivered',
    enqueuedAt: record.enqueuedAt ?? null,
    deliveredAt: record.deliveredAt ?? null,
  };
}

/** Queue of result envelopes that must survive until the bridge acks them. */
export class Outbox {
  #storageLocal;
  #now;
  #deliveredIds = new Set();

  constructor({ storageLocal, now = Date.now } = {}) {
    if (!storageLocal) {
      throw new StoreError('storage_unavailable', 'Outbox requires storage.local');
    }
    if (typeof now !== 'function') {
      throw new StoreError('invalid_clock', 'now must be a function returning milliseconds');
    }
    this.#storageLocal = storageLocal;
    this.#now = now;
  }

  enqueue(entry) {
    return withStorageLock(this.#storageLocal, () => this.#enqueueLocked(entry));
  }

  async #enqueueLocked(entry) {
    if (!isRecord(entry)) throw new StoreError('invalid_outbox', 'outbox entry must be an object');
    assertNoSecretKeys(entry, { label: 'outbox entry' });
    const id = normalizeId(outboxId(entry), 'outbox id');
    const now = this.#now();
    const record = cloneValue({
      ...entry,
      id,
      enqueuedAt: typeof entry.enqueuedAt === 'number' ? entry.enqueuedAt : now,
      deliveredAt: entry.deliveredAt ?? null,
      attempts: Number.isInteger(entry.attempts) ? entry.attempts : 0,
    });
    const durable = JSON.parse(
      jsonText(record, 'invalid_outbox', 'outbox entry must be JSON serializable'),
    );

    const index = await readIndex(this.#storageLocal, OUTBOX_INDEX_KEY, 'outbox index');
    index.entries[id] = outboxIndexEntry(durable);
    await storageSet(
      this.#storageLocal,
      {
        [`${OUTBOX_PREFIX}${id}`]: durable,
        [OUTBOX_INDEX_KEY]: indexValue(index),
      },
      `outbox entry ${id}`,
    );
    return cloneValue(durable);
  }

  async get(id) {
    const outboxIdValue = normalizeId(id, 'outbox id');
    const key = `${OUTBOX_PREFIX}${outboxIdValue}`;
    const got = await storageGet(this.#storageLocal, key, 'outbox entry');
    return got[key] === undefined ? null : cloneValue(got[key]);
  }

  async list({ includeDelivered = false, limit } = {}) {
    const max = normalizeLimit(limit);
    const index = await readIndex(this.#storageLocal, OUTBOX_INDEX_KEY, 'outbox index');
    const ids = Object.keys(index.entries);
    if (ids.length === 0) return [];
    const keys = ids.map((id) => `${OUTBOX_PREFIX}${id}`);
    const got = await storageGet(this.#storageLocal, keys, 'outbox entries');
    const records = [];
    for (const id of ids) {
      const record = got[`${OUTBOX_PREFIX}${id}`];
      if (!isRecord(record)) continue;
      const delivered = record.deliveredAt !== null && record.deliveredAt !== undefined;
      if (delivered && !includeDelivered) continue;
      records.push(cloneValue(record));
    }
    records.sort(
      (a, b) =>
        (a.enqueuedAt ?? 0) - (b.enqueuedAt ?? 0) || String(a.id).localeCompare(String(b.id)),
    );
    return max === undefined ? records : records.slice(0, max);
  }

  /** Mark a queued result delivered. Idempotent: the first ack wins. */
  markDelivered(id, options = {}) {
    return withStorageLock(this.#storageLocal, () => this.#markDeliveredLocked(id, options));
  }

  async #markDeliveredLocked(id, { deliveredAt, meta, entry } = {}) {
    const outboxIdValue = normalizeId(id, 'outbox id');
    const key = `${OUTBOX_PREFIX}${outboxIdValue}`;
    let existing;
    if (
      !this.#deliveredIds.has(outboxIdValue) &&
      isRecord(entry) &&
      outboxId(entry) === outboxIdValue
    ) {
      existing = entry;
    } else {
      const got = await storageGet(this.#storageLocal, key, 'outbox entry');
      existing = got[key];
    }
    if (!isRecord(existing)) return null;
    if (existing.deliveredAt !== null && existing.deliveredAt !== undefined) {
      this.#deliveredIds.add(outboxIdValue);
      return cloneValue(existing);
    }

    const record = cloneValue({
      ...existing,
      deliveredAt: typeof deliveredAt === 'number' ? deliveredAt : this.#now(),
    });
    if (meta !== undefined) record.deliveryMeta = cloneValue(meta);
    const durable = JSON.parse(
      jsonText(record, 'invalid_outbox', 'outbox entry must be JSON serializable'),
    );

    const index = await readIndex(this.#storageLocal, OUTBOX_INDEX_KEY, 'outbox index');
    index.entries[outboxIdValue] = outboxIndexEntry(durable);
    await storageSet(
      this.#storageLocal,
      { [key]: durable, [OUTBOX_INDEX_KEY]: indexValue(index) },
      `outbox entry ${outboxIdValue}`,
    );
    this.#deliveredIds.add(outboxIdValue);
    return cloneValue(durable);
  }

  remove(id) {
    return withStorageLock(this.#storageLocal, () => this.#removeLocked(id));
  }

  async #removeLocked(id) {
    const outboxIdValue = normalizeId(id, 'outbox id');
    this.#deliveredIds.delete(outboxIdValue);
    const index = await readIndex(this.#storageLocal, OUTBOX_INDEX_KEY, 'outbox index');
    const existed = Object.prototype.hasOwnProperty.call(index.entries, outboxIdValue);
    delete index.entries[outboxIdValue];
    await storageRemove(this.#storageLocal, `${OUTBOX_PREFIX}${outboxIdValue}`, 'outbox entry');
    await writeIndex(this.#storageLocal, OUTBOX_INDEX_KEY, index, 'outbox index');
    return existed;
  }

  /**
   * Retention for delivered results. Pending results are durable obligations
   * and are never dropped by the record cap while it is non-zero; only aged
   * delivered entries and delivered overflow are removed. `maxRecords: 0` is
   * the explicit purge-everything policy. A non-zero cap may be exceeded when
   * pending entries alone exceed it; the report's `kept` lists them.
   */
  prune(options = {}) {
    return withStorageLock(this.#storageLocal, () => this.#pruneLocked(options));
  }

  async #pruneLocked({
    maxRecords = DEFAULT_OUTBOX_MAX_RECORDS,
    maxAgeMs = DEFAULT_OUTBOX_MAX_AGE_MS,
  } = {}) {
    const max = normalizeMaxRecords(maxRecords, DEFAULT_OUTBOX_MAX_RECORDS);
    const age = normalizeMaxAge(maxAgeMs, DEFAULT_OUTBOX_MAX_AGE_MS);
    const all = await storageGet(this.#storageLocal, null, 'outbox');
    const now = this.#now();
    const items = [];

    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith(OUTBOX_PREFIX) || key === OUTBOX_INDEX_KEY || !isRecord(value)) continue;
      const id = key.slice(OUTBOX_PREFIX.length);
      items.push({
        key,
        id,
        record: value,
        deliveredAt: typeof value.deliveredAt === 'number' ? value.deliveredAt : null,
        enqueuedAt: typeof value.enqueuedAt === 'number' ? value.enqueuedAt : 0,
      });
    }

    const removed = [];
    const kept = [];
    for (const item of items) {
      if (
        item.deliveredAt !== null &&
        age !== Infinity &&
        now - item.deliveredAt > age
      ) {
        removed.push(item);
      } else {
        kept.push(item);
      }
    }

    if (kept.length > max) {
      const candidates = [...kept].sort((a, b) => {
        const aDelivered = a.deliveredAt !== null ? 1 : 0;
        const bDelivered = b.deliveredAt !== null ? 1 : 0;
        if (aDelivered !== bDelivered) return bDelivered - aDelivered;
        if (aDelivered === 1) return (a.deliveredAt ?? 0) - (b.deliveredAt ?? 0);
        return (a.enqueuedAt ?? 0) - (b.enqueuedAt ?? 0);
      });
      const wanted = kept.length - max;
      const overflow = [];
      for (const item of candidates) {
        if (overflow.length >= wanted) break;
        // Pending results survive a non-zero cap: losing one loses a result
        // the bridge has not acknowledged yet.
        if (item.deliveredAt === null && max > 0) continue;
        overflow.push(item);
      }
      const overflowKeys = new Set(overflow.map((item) => item.key));
      removed.push(...overflow);
      for (let i = kept.length - 1; i >= 0; i -= 1) {
        if (overflowKeys.has(kept[i].key)) kept.splice(i, 1);
      }
    }

    if (removed.length > 0) {
      await storageRemove(
        this.#storageLocal,
        removed.map((item) => item.key),
        'outbox entries',
      );
    }

    const index = { version: INDEX_VERSION, revision: 0, entries: {} };
    for (const item of kept) index.entries[item.id] = outboxIndexEntry(item.record);
    await writeIndex(this.#storageLocal, OUTBOX_INDEX_KEY, index, 'outbox index');

    return {
      scanned: items.length,
      removed: removed.map((item) => item.id),
      kept: kept.map((item) => item.id),
    };
  }
}

export function createOutbox({ storageLocal, now = Date.now } = {}) {
  return new Outbox({ storageLocal, now });
}

// ---------------------------------------------------------------------------
// JobStore: the service worker's single-writer storage facade
// ---------------------------------------------------------------------------

/**
 * Durable job store. Construct with injected areas for tests, or let
 * `createJobStore()` resolve storage.local/session/sync from the extension API.
 */
export class JobStore {
  #storageLocal;
  #storageSession;
  #storageSync;
  #indexedDBFactory;
  #now;
  #journal;
  #journalPromise = null;
  #journalOwned = false;
  #outbox;
  #accessLevels = new Map();

  constructor({
    storageLocal,
    storageSession,
    storageSync,
    indexedDBFactory = globalThis.indexedDB,
    now = Date.now,
    journal,
    applyAccessLevel = false,
  } = {}) {
    const areas = resolveStorageAreas({ storageLocal, storageSession, storageSync });
    this.#storageLocal = areas.storageLocal;
    this.#storageSession = areas.storageSession;
    this.#storageSync = areas.storageSync;

    if (typeof now !== 'function') {
      throw new StoreError('invalid_clock', 'now must be a function returning milliseconds');
    }
    this.#now = now;
    this.#indexedDBFactory = indexedDBFactory ?? null;
    this.#journal = journal ?? null;
    this.#outbox = this.#storageLocal
      ? new Outbox({ storageLocal: this.#storageLocal, now: this.#now })
      : null;
    if (applyAccessLevel) {
      this.setAccessLevel().catch(() => {});
    }
  }

  get storageLocal() {
    return this.#storageLocal;
  }

  get storageSession() {
    return this.#storageSession;
  }

  get storageSync() {
    return this.#storageSync;
  }

  get journal() {
    return this.#journal;
  }

  get outbox() {
    return this.#outbox;
  }

  #requireLocal(method) {
    if (!this.#storageLocal) {
      throw new StoreError('storage_unavailable', `${method}: storage.local is unavailable`);
    }
    return this.#storageLocal;
  }

  #requireSession(method) {
    if (!this.#storageSession) {
      throw new StoreError('storage_unavailable', `${method}: storage.session is unavailable`);
    }
    return this.#storageSession;
  }

  #requireSync(method) {
    if (!this.#storageSync) {
      throw new StoreError('storage_unavailable', `${method}: storage.sync is unavailable`);
    }
    return this.#storageSync;
  }

  #requireOutbox(method) {
    if (!this.#outbox) {
      throw new StoreError('storage_unavailable', `${method}: storage.local is unavailable`);
    }
    return this.#outbox;
  }

  /**
   * Best-effort TRUSTED_CONTEXTS access level. Never throws. The call is made
   * at most once per level per store, so the runtime can apply it eagerly and
   * a later explicit call still returns the same report without re-asking the
   * browser API.
   */
  setAccessLevel(level = 'TRUSTED_CONTEXTS') {
    const normalized =
      level === 'TRUSTED_AND_UNTRUSTED_CONTEXTS' ? level : 'TRUSTED_CONTEXTS';
    if (!this.#accessLevels.has(normalized)) {
      this.#accessLevels.set(
        normalized,
        setStorageAccessLevel({
          storageLocal: this.#storageLocal,
          storageSession: this.#storageSession,
          level: normalized,
        }),
      );
    }
    return this.#accessLevels.get(normalized);
  }

  // -- jobs ---------------------------------------------------------------

  /**
   * Persist a job snapshot and update the index in one storage.local.set.
   * `schemaVersion`, `requestId`, `state`, `seq` and any other caller fields
   * are preserved; `id`, `createdAt` and `updatedAt` are maintained here.
   */
  async saveJob(job) {
    const local = this.#requireLocal('saveJob');
    return withStorageLock(local, () => this.#saveJobLocked(local, job));
  }

  async #saveJobLocked(local, job) {
    if (!isRecord(job)) throw new StoreError('invalid_job', 'job must be an object');
    assertNoSecretKeys(job, { label: 'job' });

    const id = normalizeId(job.id ?? job.jobId, 'job id');
    const now = this.#now();
    const index = await readIndex(local, JOB_INDEX_KEY, 'job index');
    const previous = index.entries[id];

    const record = cloneValue({
      ...job,
      id,
      createdAt:
        typeof previous?.createdAt === 'number'
          ? previous.createdAt
          : typeof job.createdAt === 'number'
            ? job.createdAt
            : now,
      updatedAt: now,
    });
    const durable = JSON.parse(jsonText(record, 'invalid_job', 'job must be JSON serializable'));

    index.entries[id] = jobIndexEntry(durable);
    await storageSet(
      local,
      {
        [`${JOB_PREFIX}${id}`]: durable,
        [JOB_INDEX_KEY]: indexValue(index),
      },
      `job ${id}`,
    );
    return cloneValue(durable);
  }

  /**
   * Persist a terminal job snapshot (and optional outbox entry) in one
   * storage.local.set, reading both indexes in a single get. The write stays
   * under the shared storage lock so concurrent jobs still serialize their
   * index updates without extra read/write round trips on the result path.
   */
  async commitTerminal({ job, outboxEntry = null } = {}) {
    const local = this.#requireLocal('commitTerminal');
    return withStorageLock(local, () => this.#commitTerminalLocked(local, { job, outboxEntry }));
  }

  async #commitTerminalLocked(local, { job, outboxEntry }) {
    if (!isRecord(job)) throw new StoreError('invalid_job', 'job must be an object');
    assertNoSecretKeys(job, { label: 'job' });
    const hasOutbox = outboxEntry !== null && outboxEntry !== undefined;
    if (hasOutbox) {
      if (!isRecord(outboxEntry)) {
        throw new StoreError('invalid_outbox', 'outbox entry must be an object');
      }
      assertNoSecretKeys(outboxEntry, { label: 'outbox entry' });
    }

    const now = this.#now();
    const jobId = normalizeId(job.id ?? job.jobId, 'job id');
    const indexKeys = hasOutbox ? [JOB_INDEX_KEY, OUTBOX_INDEX_KEY] : JOB_INDEX_KEY;
    const got = await storageGet(local, indexKeys, hasOutbox ? 'job and outbox indexes' : 'job index');
    const jobIndex = normalizeIndex(got[JOB_INDEX_KEY]);
    const previous = jobIndex.entries[jobId];

    const record = cloneValue({
      ...job,
      id: jobId,
      createdAt:
        typeof previous?.createdAt === 'number'
          ? previous.createdAt
          : typeof job.createdAt === 'number'
            ? job.createdAt
            : now,
      updatedAt: now,
    });
    const durableJob = JSON.parse(
      jsonText(record, 'invalid_job', 'job must be JSON serializable'),
    );
    jobIndex.entries[jobId] = jobIndexEntry(durableJob);

    const items = {
      [`${JOB_PREFIX}${jobId}`]: durableJob,
      [JOB_INDEX_KEY]: indexValue(jobIndex),
    };

    let durableOutbox = null;
    if (hasOutbox) {
      const outboxIdValue = normalizeId(outboxId(outboxEntry), 'outbox id');
      const outboxIndex = normalizeIndex(got[OUTBOX_INDEX_KEY]);
      const outboxRecord = cloneValue({
        ...outboxEntry,
        id: outboxIdValue,
        enqueuedAt:
          typeof outboxEntry.enqueuedAt === 'number' ? outboxEntry.enqueuedAt : now,
        deliveredAt: outboxEntry.deliveredAt ?? null,
        attempts: Number.isInteger(outboxEntry.attempts) ? outboxEntry.attempts : 0,
      });
      durableOutbox = JSON.parse(
        jsonText(outboxRecord, 'invalid_outbox', 'outbox entry must be JSON serializable'),
      );
      outboxIndex.entries[outboxIdValue] = outboxIndexEntry(durableOutbox);
      items[`${OUTBOX_PREFIX}${outboxIdValue}`] = durableOutbox;
      items[OUTBOX_INDEX_KEY] = indexValue(outboxIndex);
    }

    await storageSet(local, items, `terminal job ${jobId}`);
    return {
      job: cloneValue(durableJob),
      outbox: durableOutbox === null ? null : cloneValue(durableOutbox),
    };
  }

  async getJob(id) {
    const local = this.#requireLocal('getJob');
    const jobId = normalizeId(id, 'job id');
    const key = `${JOB_PREFIX}${jobId}`;
    const got = await storageGet(local, key, 'job');
    return got[key] === undefined ? null : cloneValue(got[key]);
  }

  /** Job records newest first. Terminal jobs are hidden unless requested. */
  async listJobs({ includeTerminal = false, terminalStates = TERMINAL_JOB_STATES, limit } = {}) {
    const local = this.#requireLocal('listJobs');
    const max = normalizeLimit(limit);
    const terminal = terminalStates instanceof Set ? terminalStates : new Set(terminalStates);
    const index = await readIndex(local, JOB_INDEX_KEY, 'job index');
    const ids = Object.keys(index.entries);
    if (ids.length === 0) return [];

    const got = await storageGet(
      local,
      ids.map((id) => `${JOB_PREFIX}${id}`),
      'jobs',
    );
    const records = [];
    for (const id of ids) {
      const record = got[`${JOB_PREFIX}${id}`];
      if (!isRecord(record)) continue;
      const state = record.state ?? index.entries[id]?.state;
      if (!includeTerminal && isTerminalJobState(state, terminal)) continue;
      records.push(cloneValue(record));
    }
    records.sort(
      (a, b) =>
        (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
        (b.seq ?? 0) - (a.seq ?? 0) ||
        String(a.id).localeCompare(String(b.id)),
    );
    return max === undefined ? records : records.slice(0, max);
  }

  async deleteJob(id) {
    const local = this.#requireLocal('deleteJob');
    return withStorageLock(local, () => this.#deleteJobLocked(local, id));
  }

  async #deleteJobLocked(local, id) {
    const jobId = normalizeId(id, 'job id');
    const index = await readIndex(local, JOB_INDEX_KEY, 'job index');
    const existed = Object.prototype.hasOwnProperty.call(index.entries, jobId);
    await storageRemove(local, `${JOB_PREFIX}${jobId}`, 'job');
    delete index.entries[jobId];
    await writeIndex(local, JOB_INDEX_KEY, index, 'job index');
    return existed;
  }

  /**
   * Retention: drop jobs older than maxAgeMs, then keep only the newest
   * maxRecords. Rebuilds the index and removes orphan `job:` keys.
   */
  async prune(options = {}) {
    const local = this.#requireLocal('prune');
    return withStorageLock(local, () => this.#pruneLocked(local, options));
  }

  async #pruneLocked(
    local,
    {
      maxRecords = DEFAULT_JOB_MAX_RECORDS,
      maxAgeMs = DEFAULT_JOB_MAX_AGE_MS,
    } = {},
  ) {
    const max = normalizeMaxRecords(maxRecords, DEFAULT_JOB_MAX_RECORDS);
    const age = normalizeMaxAge(maxAgeMs, DEFAULT_JOB_MAX_AGE_MS);
    const all = await storageGet(local, null, 'jobs');
    const now = this.#now();
    const current = normalizeIndex(all[JOB_INDEX_KEY]);
    const items = [];
    const junkKeys = [];

    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith(JOB_PREFIX)) continue;
      const id = key.slice(JOB_PREFIX.length);
      if (!isRecord(value)) {
        junkKeys.push(key);
        continue;
      }
      const record = cloneValue(value);
      record.id = id;
      items.push({
        key,
        id,
        record,
        updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
      });
    }

    const fresh = [];
    const removed = [];
    for (const item of items) {
      if (age !== Infinity && now - item.updatedAt > age) removed.push(item);
      else fresh.push(item);
    }
    fresh.sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
    const kept = fresh.slice(0, max);
    removed.push(...fresh.slice(max));

    const removeKeys = [...junkKeys, ...removed.map((item) => item.key)];
    if (removeKeys.length > 0) {
      await storageRemove(local, removeKeys, 'job records');
    }

    const entries = {};
    for (const item of kept) entries[item.id] = jobIndexEntry(item.record);
    current.entries = entries;
    await writeIndex(local, JOB_INDEX_KEY, current, 'job index');

    return {
      scanned: items.length,
      removed: removed.map((item) => item.id),
      kept: kept.map((item) => item.id),
    };
  }

  // -- journal ------------------------------------------------------------

  /**
   * Open the shared journal once (or return the injected one). A journal this
   * store owns is reopened after the browser closed its connection (version
   * change, abnormal close). Rejects with `indexeddb_unavailable` when the
   * context has no IndexedDB and no journal was injected.
   */
  async getJournal() {
    if (this.#journal) {
      if (!this.#journalOwned || !this.#journal.closed) return this.#journal;
      this.#journal = null;
      this.#journalOwned = false;
    }
    if (!this.#journalPromise) {
      this.#journalPromise = openJournal({
        indexedDBFactory: this.#indexedDBFactory,
        now: this.#now,
      })
        .then((journal) => {
          this.#journal = journal;
          this.#journalOwned = true;
          return journal;
        })
        .finally(() => {
          this.#journalPromise = null;
        });
    }
    return this.#journalPromise;
  }

  /**
   * Run a journal operation, reopening once when the owned connection died
   * underneath it. An injected journal is the caller's to repair.
   */
  async #withJournal(run) {
    const journal = await this.getJournal();
    try {
      return await run(journal);
    } catch (error) {
      if (!this.#journalOwned || !journal.closed) throw error;
      const reopened = await this.getJournal();
      if (reopened === journal) throw error;
      return run(reopened);
    }
  }

  async appendEvent(event, options) {
    return this.#withJournal((journal) => journal.appendEvent(event, options));
  }

  async appendEvents(events, options) {
    return this.#withJournal((journal) => journal.appendEvents(events, options));
  }

  async getEvents(jobId, options) {
    return this.#withJournal((journal) => journal.getEvents(jobId, options));
  }

  async getEvent(jobId, seq) {
    return this.#withJournal((journal) => journal.getEvent(jobId, seq));
  }

  async countEvents(jobId) {
    return this.#withJournal((journal) => journal.countEvents(jobId));
  }

  async latestSeq(jobId) {
    return this.#withJournal((journal) => journal.latestSeq(jobId));
  }

  async putPayload(jobId, key, value) {
    return this.#withJournal((journal) => journal.putPayload(jobId, key, value));
  }

  async getPayload(jobId, key) {
    return this.#withJournal((journal) => journal.getPayload(jobId, key));
  }

  async deletePayload(jobId, key) {
    return this.#withJournal((journal) => journal.deletePayload(jobId, key));
  }

  async pruneJob(jobId) {
    return this.#withJournal((journal) => journal.pruneJob(jobId));
  }

  // -- outbox -------------------------------------------------------------

  async enqueueOutbox(entry) {
    return this.#requireOutbox('enqueueOutbox').enqueue(entry);
  }

  async listOutbox(options) {
    return this.#requireOutbox('listOutbox').list(options);
  }

  async getOutbox(id) {
    return this.#requireOutbox('getOutbox').get(id);
  }

  async markDelivered(id, options) {
    return this.#requireOutbox('markDelivered').markDelivered(id, options);
  }

  async deleteOutbox(id) {
    return this.#requireOutbox('deleteOutbox').remove(id);
  }

  async pruneOutbox(options) {
    return this.#requireOutbox('pruneOutbox').prune(options);
  }

  // -- settings (storage.sync, tiny values only) --------------------------

  async saveSettings(patch, { merge = true, maxBytes = DEFAULT_SETTINGS_MAX_BYTES } = {}) {
    const sync = this.#requireSync('saveSettings');
    if (!isPlainObject(patch)) {
      throw new StoreError('invalid_settings', 'settings patch must be a plain object');
    }
    assertNoSecretKeys(patch, { label: 'settings', deep: true, strict: true });

    const existing = merge ? await this.getSettings() : {};
    const next = { ...existing, ...cloneValue(patch) };
    const text = jsonText(next, 'invalid_settings', 'settings must be JSON serializable');
    if (utf8ByteLength(text) > maxBytes) {
      throw new StoreError(
        'settings_too_large',
        `settings exceed ${maxBytes} bytes; storage.sync is for small settings only`,
        { details: { bytes: utf8ByteLength(text), maxBytes } },
      );
    }
    const durable = JSON.parse(text);
    await storageSet(sync, { [SETTINGS_KEY]: durable }, 'settings');
    return cloneValue(durable);
  }

  async getSettings(defaults = {}) {
    const sync = this.#requireSync('getSettings');
    if (!isPlainObject(defaults)) {
      throw new StoreError('invalid_settings', 'settings defaults must be a plain object');
    }
    const got = await storageGet(sync, SETTINGS_KEY, 'settings');
    const stored = isPlainObject(got[SETTINGS_KEY]) ? got[SETTINGS_KEY] : {};
    return { ...cloneValue(defaults), ...cloneValue(stored) };
  }

  async clearSettings() {
    const sync = this.#requireSync('clearSettings');
    await storageRemove(sync, SETTINGS_KEY, 'settings');
  }

  // -- session state (storage.session, ephemeral) -------------------------

  async setSessionState(key, value) {
    const session = this.#requireSession('setSessionState');
    const stateKey = normalizeId(key, 'session key');
    assertNoSecretKeys({ [stateKey]: value }, { label: 'session state', deep: true, strict: true });
    const stored = cloneValue(value);
    const durable = JSON.parse(
      jsonText(stored, 'invalid_session_state', 'session state must be JSON serializable'),
    );
    await withStorageLock(session, () =>
      storageSet(session, { [`${SESSION_PREFIX}${stateKey}`]: durable }, 'session state'),
    );
    return cloneValue(durable);
  }

  async getSessionState(key, fallback = null) {
    const session = this.#requireSession('getSessionState');
    const stateKey = normalizeId(key, 'session key');
    const storageKey = `${SESSION_PREFIX}${stateKey}`;
    const got = await storageGet(session, storageKey, 'session state');
    return got[storageKey] === undefined ? cloneValue(fallback) : cloneValue(got[storageKey]);
  }

  async deleteSessionState(key) {
    const session = this.#requireSession('deleteSessionState');
    const stateKey = normalizeId(key, 'session key');
    await storageRemove(session, `${SESSION_PREFIX}${stateKey}`, 'session state');
  }

  /** Close the journal only when this store opened it. */
  async close() {
    if (this.#journalOwned && this.#journal) {
      const journal = this.#journal;
      this.#journal = null;
      this.#journalOwned = false;
      await journal.close();
    }
  }
}

function jobIndexEntry(record) {
  return {
    id: record.id,
    requestId: typeof record.requestId === 'string' ? record.requestId : null,
    state: typeof record.state === 'string' ? record.state : null,
    seq: Number.isFinite(record.seq) ? record.seq : null,
    schemaVersion: record.schemaVersion ?? null,
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : null,
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : null,
  };
}

/**
 * Create the service-worker job store. Applies TRUSTED_CONTEXTS to
 * storage.local/session when the API exists (best effort, never throws);
 * pass `applyAccessLevel: false` to skip it.
 */
export function createJobStore(options = {}) {
  const store = new JobStore(options);
  if (options.applyAccessLevel !== false) {
    store.setAccessLevel().catch(() => {});
  }
  return store;
}
