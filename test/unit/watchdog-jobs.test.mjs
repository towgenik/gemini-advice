/**
 * Unit tests for extension/lib/watchdog.js and extension/lib/jobs.js.
 *
 * Zero dependencies, no browser, no processes. Time, alarms and timers are
 * injected fakes; the reducers are additionally run with throwing timer and
 * clock globals to prove they never schedule or read time themselves.
 *
 * Run: node --test test/unit/watchdog-jobs.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Watchdog,
  WatchdogError,
  WATCHDOG_ALARM_PREFIX,
  DEFAULT_ALARM_MIN_DELAY_MS,
  MAX_TIMER_DELAY_MS,
  createWatchdog,
  resolveAlarmsApi,
  isDeadlineExpiry,
} from '../../extension/lib/watchdog.js';

import {
  DEFAULT_BUDGETS,
  COMPLETION_CHECKS,
  createInitialJob,
  createTurnState,
  reduceJob,
  reduceTurn,
  isTerminal,
  isResumable,
  deadlineFor,
  evaluateCompletion,
} from '../../extension/lib/jobs.js';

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

function fakeScheduler() {
  let nextId = 1;
  const timers = new Map();
  const calls = [];
  const api = {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      calls.push({ op: 'set', id, ms });
      return id;
    },
    clearTimeout(id) {
      calls.push({ op: 'clear', id });
      timers.delete(id);
    },
    fire(id) {
      const timer = timers.get(id);
      if (!timer) throw new Error(`no pending timer ${id}`);
      timers.delete(id);
      timer.fn();
    },
    fireNext() {
      const id = timers.keys().next().value;
      if (id === undefined) throw new Error('no pending timers');
      api.fire(id);
    },
    pending() {
      return [...timers.entries()].map(([id, timer]) => ({ id, ms: timer.ms }));
    },
    pendingDelays() {
      return [...timers.values()].map((timer) => timer.ms);
    },
  };
  return api;
}

function fakeEvent() {
  const listeners = new Set();
  return {
    listeners,
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    emit(value) {
      for (const fn of [...listeners]) fn(value);
    },
  };
}

function fakeAlarms(options = {}) {
  const calls = [];
  const created = [];
  const cleared = [];
  const existing = new Map();
  const onAlarm = fakeEvent();
  const alarms = {
    onAlarm,
    create(name, info) {
      calls.push({ op: 'create', name, info });
      if (options.createImpl) return options.createImpl(name, info);
      created.push({ name, info });
      existing.set(name, { name, scheduledTime: info?.when });
      return Promise.resolve();
    },
    clear(name) {
      calls.push({ op: 'clear', name });
      cleared.push(name);
      existing.delete(name);
      return Promise.resolve(true);
    },
    get(name) {
      calls.push({ op: 'get', name });
      return Promise.resolve(existing.get(name) ?? null);
    },
  };
  return { alarms, calls, created, cleared, existing, onAlarm };
}

function makeWatchdog(options = {}) {
  const clock = options.clock ?? fakeClock(1000);
  const scheduler = options.scheduler === undefined ? fakeScheduler() : options.scheduler;
  const alarmsBundle = options.alarmsBundle === undefined ? fakeAlarms() : options.alarmsBundle;
  const errors = [];
  const unknown = [];
  const wd = new Watchdog({
    alarms: alarmsBundle ? alarmsBundle.alarms : null,
    scheduler,
    now: clock.now,
    alarmMinDelayMs: options.alarmMinDelayMs ?? DEFAULT_ALARM_MIN_DELAY_MS,
    shortDeadlineMaxMs: options.shortDeadlineMaxMs,
    namespace: options.namespace,
    listen: options.listen ?? false,
    onError: (error) => errors.push(error),
    onUnknownAlarm: options.onUnknownAlarm ?? ((name, alarm) => unknown.push({ name, alarm })),
  });
  return { wd, clock, scheduler, alarmsBundle, errors, unknown };
}

function throwsCode(fn, code) {
  assert.throws(
    fn,
    (error) => error instanceof WatchdogError && error.code === code,
    `expected WatchdogError with code ${code}`,
  );
}

function job(overrides = {}) {
  return createInitialJob({
    id: 'gj_1',
    promptHash: 'hash-1',
    prompt: 'hello',
    conversationId: 'gc_1',
    createdAt: 1000,
    ...overrides,
  });
}

function submittedJob(overrides = {}) {
  let machine = job(overrides);
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'e-enqueue' }, 1000).job;
  machine = reduceJob(
    machine,
    { type: 'submit_intent', eventId: 'e-submit', tabId: 7, baseline: { userTurns: 1, assistantTurns: 1 } },
    1100,
  ).job;
  machine = reduceJob(machine, { type: 'click_sent', eventId: 'e-click' }, 1200).job;
  return machine;
}

function acceptedJob(overrides = {}) {
  let machine = submittedJob(overrides);
  machine = reduceJob(machine, { type: 'accepted', eventId: 'e-accepted', positive: true }, 1300).job;
  return machine;
}

function effectTypes(effects) {
  return effects.map((effect) => effect.type);
}

function hasEffect(effects, type) {
  return effects.some((effect) => effect.type === type);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function withThrowingTimers(fn) {
  const names = ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'];
  const saved = new Map(names.map((name) => [name, globalThis[name]]));
  try {
    for (const name of names) {
      globalThis[name] = () => {
        throw new Error(`reducer used ${name}`);
      };
    }
    return fn();
  } finally {
    for (const name of names) globalThis[name] = saved.get(name);
  }
}

function withThrowingClock(fn) {
  const saved = Date.now;
  try {
    Date.now = () => {
      throw new Error('reducer read Date.now()');
    };
    return fn();
  } finally {
    Date.now = saved;
  }
}

/* -------------------------------------------------------------------------- */
/* watchdog.js - constants and API resolution                                 */
/* -------------------------------------------------------------------------- */

test('watchdog constants and alarm namespace', () => {
  assert.equal(WATCHDOG_ALARM_PREFIX, 'watchdog:');
  assert.equal(DEFAULT_ALARM_MIN_DELAY_MS, 30_000);
  assert.equal(MAX_TIMER_DELAY_MS, 2_147_483_647);

  const alarms = { create() {} };
  assert.equal(resolveAlarmsApi({ browser: { alarms }, chrome: { alarms: {} } }), alarms);
  const chromeAlarms = { create() {} };
  assert.equal(resolveAlarmsApi({ chrome: { alarms: chromeAlarms } }), chromeAlarms);
  assert.equal(resolveAlarmsApi({}), null);

  const { wd } = makeWatchdog({ namespace: 'custom' });
  const handle = wd.arm('x', 1000, () => {});
  assert.equal(handle.alarmName, 'custom:x');
});

test('isDeadlineExpiry only accepts watchdog expiry payloads', () => {
  assert.equal(isDeadlineExpiry({ kind: 'deadline', status: 'expired', success: false }), true);
  assert.equal(isDeadlineExpiry({ kind: 'short-deadline', status: 'expired', success: false }), true);
  assert.equal(isDeadlineExpiry({ kind: 'deadline', status: 'completed', success: true }), false);
  assert.equal(isDeadlineExpiry({ kind: 'result', status: 'expired', success: false }), false);
  assert.equal(isDeadlineExpiry(null), false);
});

/* -------------------------------------------------------------------------- */
/* watchdog.js - deadline math and backend selection                          */
/* -------------------------------------------------------------------------- */

test('arm computes expiresAt from the injected clock and pending() reports remaining time', () => {
  const clock = fakeClock(1000);
  const { wd, scheduler } = makeWatchdog({ clock });

  const handle = wd.arm('turn', 20_000, () => {});
  assert.equal(handle.name, 'turn');
  assert.equal(handle.alarmName, 'watchdog:turn');
  assert.equal(handle.expiresAt, 21_000);
  assert.equal(handle.active, true);
  assert.equal(wd.size, 1);
  assert.equal(wd.has('turn'), true);
  assert.equal(wd.get('missing'), null);

  assert.deepEqual(scheduler.pendingDelays(), [20_000]);
  const [pending] = wd.pending();
  assert.equal(pending.remainingMs, 20_000);
  assert.equal(pending.hasTimer, true);
  assert.equal(pending.alarmArmed, true);

  clock.advance(5_000);
  assert.equal(wd.get('turn').expiresAt, 21_000);
  assert.equal(wd.pending()[0].remainingMs, 15_000);

  wd.arm('second', 5_000, () => {});
  assert.deepEqual(wd.pending().map((entry) => entry.name), ['second', 'turn']);
});

test('backend selection uses the timer only below the short deadline bound', () => {
  const below = makeWatchdog({ clock: fakeClock(1000) });
  below.wd.arm('below', 29_999, () => {});
  assert.deepEqual(below.scheduler.pendingDelays(), [29_999]);
  assert.equal(below.alarmsBundle.created.length, 1, 'short deadlines keep the alarm backstop');

  below.wd.arm('at-bound', 30_000, () => {});
  assert.deepEqual(below.scheduler.pendingDelays(), [29_999], 'a 30 s deadline is alarm-only');
  assert.equal(below.alarmsBundle.created.length, 2);

  const custom = makeWatchdog({ clock: fakeClock(0), shortDeadlineMaxMs: 10_000 });
  custom.wd.arm('at-custom-bound', 10_000, () => {});
  assert.deepEqual(custom.scheduler.pendingDelays(), []);
  custom.wd.arm('below-custom', 9_999, () => {});
  assert.deepEqual(custom.scheduler.pendingDelays(), [9_999]);

  const flags = makeWatchdog({ clock: fakeClock(0) });
  flags.wd.arm('no-timer', 1_000, () => {}, { timer: false });
  assert.deepEqual(flags.scheduler.pendingDelays(), []);
  flags.wd.arm('no-alarm', 1_000, () => {}, { alarm: false });
  assert.deepEqual(flags.scheduler.pendingDelays(), [1_000]);
  assert.equal(flags.alarmsBundle.created.length, 1);
});

test('alarm when time never asks for less than the API minimum', () => {
  const clock = fakeClock(1000);
  const { wd, alarmsBundle } = makeWatchdog({ clock });

  wd.arm('long', 45_000, () => {});
  assert.equal(alarmsBundle.created[0].info.when, 46_000);

  clock.advance(20_000);
  wd.handleAlarm('watchdog:long');
  // remaining is 25 s, but alarms cannot honour less than 30 s.
  assert.equal(alarmsBundle.created[1].info.when, 51_000);

  const minimum = makeWatchdog({ clock: fakeClock(1000), alarmMinDelayMs: 60_000 });
  minimum.wd.arm('short', 5_000, () => {});
  assert.equal(minimum.alarmsBundle.created[0].info.when, 61_000);
});

test('timer delay is capped at the 32-bit maximum', () => {
  const { wd, scheduler } = makeWatchdog({ clock: fakeClock(1000) });
  const handle = wd.arm('huge', 3_000_000_000, () => {}, { timer: true, alarm: false });
  assert.equal(handle.expiresAt, 3_000_001_000);
  assert.deepEqual(scheduler.pendingDelays(), [MAX_TIMER_DELAY_MS]);
});

test('arm validates its inputs and available backends', () => {
  throwsCode(() => new Watchdog({ now: 123 }), 'invalid_clock');
  throwsCode(() => new Watchdog({ scheduler: {}, now: () => 0 }), 'invalid_scheduler');
  throwsCode(() => new Watchdog({ alarmMinDelayMs: -1, now: () => 0 }), 'invalid_delay');

  const { wd } = makeWatchdog();
  throwsCode(() => wd.arm('', 1000, () => {}), 'invalid_name');
  throwsCode(() => wd.arm('x', -1, () => {}), 'invalid_delay');
  throwsCode(() => wd.arm('x', Number.NaN, () => {}), 'invalid_delay');
  throwsCode(() => wd.arm('x', Infinity, () => {}), 'invalid_delay');
  throwsCode(() => wd.arm('x', 1000, null), 'invalid_callback');

  const noAlarms = makeWatchdog({ alarmsBundle: null });
  throwsCode(() => noAlarms.wd.arm('x', 1000, () => {}, { alarm: true }), 'alarm_unavailable');

  const noScheduler = makeWatchdog({ scheduler: false });
  throwsCode(() => noScheduler.wd.arm('x', 1000, () => {}, { timer: true }), 'scheduler_unavailable');

  const noBackend = makeWatchdog({ alarmsBundle: null, scheduler: false });
  throwsCode(() => noBackend.wd.arm('x', 1000, () => {}), 'no_backend');
});

/* -------------------------------------------------------------------------- */
/* watchdog.js - lifecycle transitions                                        */
/* -------------------------------------------------------------------------- */

test('re-arming a name replaces and disarms the previous deadline', () => {
  const { wd, scheduler, alarmsBundle } = makeWatchdog({ clock: fakeClock(1000) });
  const first = wd.arm('same', 5_000, () => {});
  const second = wd.arm('same', 7_000, () => {});

  assert.equal(first.active, false);
  assert.equal(first.cancelled, true);
  assert.equal(first.cancelReason, 'replaced');
  assert.equal(second.active, true);
  assert.equal(wd.size, 1);
  assert.equal(wd.get('same').delayMs, 7_000);
  assert.deepEqual(scheduler.pendingDelays(), [7_000]);
  assert.deepEqual(alarmsBundle.cleared, ['watchdog:same']);

  const reset = wd.reset('same', 9_000, () => {});
  assert.equal(second.cancelReason, 'replaced');
  assert.equal(reset.active, true);
  assert.equal(wd.get('same').delayMs, 9_000);
});

test('cancel disarms the timer and the alarm', () => {
  const { wd, scheduler, alarmsBundle } = makeWatchdog({ clock: fakeClock(1000) });
  const handle = wd.arm('turn', 5_000, () => {});

  assert.equal(wd.cancel('turn'), true);
  assert.equal(wd.cancel('turn'), false);
  assert.equal(wd.cancel('missing'), false);
  assert.equal(handle.cancelled, true);
  assert.equal(handle.active, false);
  assert.equal(handle.cancelReason, 'cancelled');
  assert.equal(wd.size, 0);
  assert.deepEqual(wd.pending(), []);
  assert.deepEqual(scheduler.pending(), []);
  assert.deepEqual(alarmsBundle.cleared, ['watchdog:turn']);
});

test('cancelAll cancels deadlines and short timers', () => {
  const { wd, scheduler } = makeWatchdog({ clock: fakeClock(0) });
  wd.arm('a', 1_000, () => {});
  wd.arm('b', 2_000, () => {});
  wd.scheduleShort('short', 500, () => {});
  assert.equal(wd.size, 2);
  assert.equal(wd.cancelAll(), 3);
  assert.equal(wd.size, 0);
  assert.deepEqual(scheduler.pending(), []);
  assert.equal(wd.cancelAll(), 0);
});

test('timer expiry reports a deadline once and clears the alarm', () => {
  const clock = fakeClock(1000);
  const { wd, scheduler, alarmsBundle } = makeWatchdog({ clock });
  const received = [];
  const handle = wd.arm('turn', 5_000, (info) => received.push(info));

  clock.advance(5_000);
  scheduler.fireNext();

  assert.equal(received.length, 1);
  const info = received[0];
  assert.equal(info.name, 'turn');
  assert.equal(info.kind, 'deadline');
  assert.equal(info.status, 'expired');
  assert.equal(info.success, false);
  assert.equal(info.source, 'timer');
  assert.equal(info.expiresAt, 6_000);
  assert.equal(info.delayMs, 5_000);
  assert.equal(info.overdueMs, 0);
  assert.equal(Object.isFrozen(info), true);
  assert.equal(isDeadlineExpiry(info), true);

  assert.equal(handle.fired, true);
  assert.equal(handle.active, false);
  assert.equal(wd.size, 0);
  assert.deepEqual(scheduler.pending(), []);
  assert.deepEqual(alarmsBundle.cleared, ['watchdog:turn']);
});

test('an early timer fire re-arms instead of expiring', () => {
  const { wd, scheduler } = makeWatchdog({ clock: fakeClock(1000) });
  let fired = 0;
  wd.arm('turn', 5_000, () => {
    fired += 1;
  });

  scheduler.fireNext();
  assert.equal(fired, 0);
  assert.equal(wd.size, 1);
  assert.deepEqual(scheduler.pendingDelays(), [5_000]);

  scheduler.fireNext();
  assert.equal(fired, 0, 'still before the deadline');
});

test('an early alarm re-arms the backstop and keeps the deadline', () => {
  const clock = fakeClock(1000);
  const { wd, scheduler, alarmsBundle } = makeWatchdog({ clock });
  let fired = 0;
  wd.arm('turn', 45_000, () => {
    fired += 1;
  });

  clock.advance(10_000);
  const outcome = wd.handleAlarm({ name: 'watchdog:turn' });
  assert.equal(outcome.handled, true);
  assert.equal(outcome.fired, false);
  assert.equal(outcome.rearmed, true);
  assert.equal(outcome.remainingMs, 35_000);
  assert.equal(fired, 0);
  assert.equal(wd.size, 1);
  assert.equal(alarmsBundle.created.length, 2);
  assert.equal(alarmsBundle.created[1].info.when, 46_000);
  // A 45 s deadline is alarm-only, so the early alarm also arms a timer for
  // the remaining time as a fallback; a second early alarm must not duplicate it.
  assert.deepEqual(scheduler.pendingDelays(), [35_000]);
  wd.handleAlarm({ name: 'watchdog:turn' });
  assert.deepEqual(scheduler.pendingDelays(), [35_000]);
});

test('an alarm at the deadline fires once and leaves the alarm cleared', () => {
  const clock = fakeClock(1000);
  const { wd, scheduler, alarmsBundle } = makeWatchdog({ clock });
  const received = [];
  wd.arm('turn', 45_000, (info) => received.push(info));

  clock.advance(45_000);
  const outcome = wd.handleAlarm({ name: 'watchdog:turn' });
  assert.equal(outcome.handled, true);
  assert.equal(outcome.fired, true);
  assert.equal(outcome.deadline.source, 'alarm');
  assert.equal(received.length, 1);
  assert.equal(received[0].source, 'alarm');
  assert.equal(wd.size, 0);
  assert.deepEqual(scheduler.pending(), []);
  assert.deepEqual(alarmsBundle.cleared, [], 'the fired alarm needs no clear');

  const again = wd.handleAlarm({ name: 'watchdog:turn' });
  assert.equal(again.handled, false);
  assert.equal(again.reason, 'unknown_deadline');
});

test('alarms.get is consulted before alarms.create so an existing cadence is not reset', () => {
  const { wd, alarmsBundle } = makeWatchdog({ clock: fakeClock(1000) });
  wd.arm('cadence', 45_000, () => {});

  const ops = alarmsBundle.calls.map((call) => call.op);
  const getIndex = ops.indexOf('get');
  const createIndex = ops.indexOf('create');
  assert.notEqual(getIndex, -1, 'alarms.get must be called before creating an alarm');
  assert.ok(getIndex < createIndex, `expected get before create, got ${ops.join(',')}`);
});

test('foreign alarms are ignored and unknown watchdog alarms are reported', () => {
  const { wd, unknown } = makeWatchdog({ clock: fakeClock(1000) });

  assert.deepEqual(wd.handleAlarm({ name: 'other:thing' }), {
    handled: false,
    fired: false,
    reason: 'not_watchdog_alarm',
  });
  assert.equal(unknown.length, 0);

  wd.arm('live', 45_000, () => {});
  const outcome = wd.handleAlarm({ name: 'watchdog:ghost' });
  assert.deepEqual(outcome, { handled: false, fired: false, reason: 'unknown_deadline', name: 'ghost' });
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].name, 'ghost');
  assert.equal(wd.size, 1, 'the live deadline is untouched');
});

test('attach/listen routes alarms through alarms.onAlarm and detach stops it', () => {
  const clock = fakeClock(1000);
  const { wd, alarmsBundle } = makeWatchdog({ clock, listen: true });
  assert.equal(alarmsBundle.onAlarm.listeners.size, 1);

  let fired = 0;
  wd.arm('attached', 45_000, () => {
    fired += 1;
  });
  clock.advance(45_000);
  alarmsBundle.onAlarm.emit({ name: 'watchdog:attached' });
  assert.equal(fired, 1);

  wd.detach();
  assert.equal(alarmsBundle.onAlarm.listeners.size, 0);
});

test('abort signals cancel deadlines and short timers', () => {
  const { wd, scheduler } = makeWatchdog({ clock: fakeClock(0) });
  const controller = new AbortController();
  const handle = wd.arm('abortable', 5_000, () => {}, { signal: controller.signal });
  controller.abort();
  assert.equal(handle.cancelled, true);
  assert.equal(handle.cancelReason, 'aborted');
  assert.deepEqual(scheduler.pending(), []);

  const shortController = new AbortController();
  let shortFired = 0;
  wd.scheduleShort('short-abort', 100, () => {
    shortFired += 1;
  }, { signal: shortController.signal });
  shortController.abort();
  assert.equal(scheduler.pending().length, 0);
  assert.equal(shortFired, 0);

  const already = new AbortController();
  already.abort();
  const preAborted = wd.arm('pre-aborted', 1_000, () => {}, { signal: already.signal });
  assert.equal(preAborted.cancelled, true);
  assert.equal(preAborted.active, false);
  const cancelPreAborted = wd.scheduleShort('pre-aborted-short', 100, () => {}, { signal: already.signal });
  assert.equal(cancelPreAborted(), false);
});

/* -------------------------------------------------------------------------- */
/* watchdog.js - short scheduler                                              */
/* -------------------------------------------------------------------------- */

test('scheduleShort is a one-shot timer that reports expiry', () => {
  const { wd, scheduler, errors } = makeWatchdog({ clock: fakeClock(0) });
  const infos = [];
  const cancel = wd.scheduleShort('short', 100, (info) => infos.push(info));

  assert.deepEqual(scheduler.pendingDelays(), [100]);
  scheduler.fireNext();
  assert.equal(infos.length, 1);
  assert.equal(infos[0].kind, 'short-deadline');
  assert.equal(infos[0].status, 'expired');
  assert.equal(infos[0].success, false);
  assert.equal(infos[0].source, 'timer');
  assert.equal(isDeadlineExpiry(infos[0]), true);
  assert.equal(cancel(), false, 'already fired');

  wd.scheduleShort('throws', 10, () => {
    throw new Error('callback boom');
  });
  scheduler.fireNext();
  assert.equal(errors.at(-1).message, 'callback boom');
});

test('scheduleShort cancel and replace clear the previous timer', () => {
  const { wd, scheduler } = makeWatchdog({ clock: fakeClock(0) });
  let firstFired = 0;
  let secondFired = 0;

  const cancel = wd.scheduleShort('same', 10, () => {
    firstFired += 1;
  });
  assert.equal(cancel(), true);
  assert.deepEqual(scheduler.pending(), []);
  assert.equal(cancel(), false);

  const first = wd.scheduleShort('same', 10, () => {
    firstFired += 1;
  });
  wd.scheduleShort('same', 20, () => {
    secondFired += 1;
  });
  assert.equal(first(), false, 'replacement already cancelled it');
  assert.deepEqual(scheduler.pendingDelays(), [20]);
  scheduler.fireNext();
  assert.equal(firstFired, 0);
  assert.equal(secondFired, 1);
});

test('scheduleShort validates input and enforces the 32-bit timer cap', () => {
  const { wd } = makeWatchdog({ clock: fakeClock(0) });
  throwsCode(() => wd.scheduleShort('', 100, () => {}), 'invalid_name');
  throwsCode(() => wd.scheduleShort('x', -1, () => {}), 'invalid_delay');
  throwsCode(() => wd.scheduleShort('x', 100, null), 'invalid_callback');
  throwsCode(() => wd.scheduleShort('x', MAX_TIMER_DELAY_MS + 1, () => {}), 'invalid_delay');

  const noScheduler = makeWatchdog({ scheduler: false });
  throwsCode(() => noScheduler.wd.scheduleShort('x', 100, () => {}), 'scheduler_unavailable');
});

test('scheduleShort rejects delays beyond the short-deadline window', () => {
  const { wd, scheduler } = makeWatchdog({ clock: fakeClock(0) });
  const cancel = wd.scheduleShort('at-bound', 30_000, () => {});
  assert.equal(typeof cancel, 'function');
  throwsCode(() => wd.scheduleShort('too-long', 30_001, () => {}), 'invalid_delay');
  assert.deepEqual(scheduler.pendingDelays(), [30_000]);
});

/* -------------------------------------------------------------------------- */
/* watchdog.js - failure handling and disposal                                */
/* -------------------------------------------------------------------------- */

test('backend failures surface as typed errors and fall back to the other backend', () => {
  const scheduler = fakeScheduler();
  const alarms = fakeAlarms({
    createImpl: () => {
      throw new Error('alarm boom');
    },
  });
  const errors = [];
  const wd = new Watchdog({ alarms: alarms.alarms, scheduler, now: () => 1000, onError: (error) => errors.push(error) });
  const handle = wd.arm('fallback', 5_000, () => {});
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'alarm_create_failed');
  assert.equal(handle.active, true);
  assert.equal(scheduler.pending().length, 1);

  const bare = new Watchdog({ alarms: alarms.alarms, scheduler: false, now: () => 1000 });
  throwsCode(() => bare.arm('boom', 5_000, () => {}), 'alarm_create_failed');

  const brokenScheduler = {
    setTimeout() {
      throw new Error('timer boom');
    },
  };
  const bundle = fakeAlarms();
  const timerErrors = [];
  const wd2 = new Watchdog({
    alarms: bundle.alarms,
    scheduler: brokenScheduler,
    now: () => 1000,
    onError: (error) => timerErrors.push(error),
  });
  const fallback = wd2.arm('fallback-2', 5_000, () => {});
  assert.equal(timerErrors.length, 1);
  assert.equal(timerErrors[0].code, 'scheduler_failed');
  assert.equal(fallback.active, true);
  assert.equal(bundle.created.length, 1);
});

test('dispose cancels everything and refuses further work', () => {
  const { wd, scheduler } = makeWatchdog({ clock: fakeClock(0) });
  const handle = wd.arm('a', 1_000, () => {});
  wd.scheduleShort('s', 100, () => {});

  wd.dispose();
  assert.equal(wd.disposed, true);
  assert.equal(handle.cancelReason, 'cancel_all');
  assert.equal(wd.size, 0);
  assert.deepEqual(scheduler.pending(), []);

  throwsCode(() => wd.arm('b', 1_000, () => {}), 'disposed');
  throwsCode(() => wd.scheduleShort('s2', 100, () => {}), 'disposed');
  wd.dispose(); // idempotent
});

test('createWatchdog is a factory for the injected-backend class', () => {
  const clock = fakeClock(0);
  const scheduler = fakeScheduler();
  const wd = createWatchdog({ scheduler, now: clock.now, alarms: null });
  assert.ok(wd instanceof Watchdog);
  wd.arm('factory', 1_000, () => {});
  assert.deepEqual(scheduler.pendingDelays(), [1_000]);
});

/* -------------------------------------------------------------------------- */
/* jobs.js - construction and basic predicates                                */
/* -------------------------------------------------------------------------- */

test('createInitialJob and createTurnState set up the two machines', () => {
  const machine = job();
  assert.equal(machine.kind, 'job');
  assert.equal(machine.state, 'queued');
  assert.equal(machine.surface, 'chat');
  assert.equal(machine.attempt, 1);
  assert.equal(machine.maxAttempts, 2);
  assert.equal(machine.epoch, 0);
  assert.equal(machine.conversationUrl, 'https://gemini.google.com/app/gc_1');
  assert.equal(machine.createdAt, 1000);
  assert.equal(machine.lastActivityAt, 1000);

  const taskJob = job({ surface: 'task' });
  assert.equal(taskJob.surface, 'task');

  const turn = createTurnState({ id: 'turn-1', conversationId: 'gc_2', baseline: { userCount: 3, modelTurns: 4 } });
  assert.equal(turn.kind, 'turn');
  assert.equal(turn.state, 'idle');
  assert.equal(turn.baseline.userTurns, 3);
  assert.equal(turn.baseline.assistantTurns, 4);

  assert.throws(() => createInitialJob({}), TypeError);
  assert.equal(isTerminal('completed'), true);
  assert.equal(isTerminal('parked'), false);
  assert.equal(isResumable('parked'), true);
  assert.equal(isResumable('idle'), true);
  assert.equal(isResumable('streaming'), false);
});

/* -------------------------------------------------------------------------- */
/* jobs.js - write-ahead submit and at-most-once click                        */
/* -------------------------------------------------------------------------- */

test('submit_intent persists the intent before emitting the click', () => {
  let machine = job();
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'e1' }, 1000).job;

  const { job: next, effects } = reduceJob(
    machine,
    { type: 'submit_intent', eventId: 'e2', tabId: 7, baseline: { userTurns: 2, assistantTurns: 2 } },
    1100,
  );
  assert.equal(next.state, 'submitting');
  const relevant = effectTypes(effects).filter((type) => type === 'persist_submit_intent' || type === 'click_send');
  assert.deepEqual(relevant, ['persist_submit_intent', 'click_send']);

  const persist = effects.find((effect) => effect.type === 'persist_submit_intent');
  const click = effects.find((effect) => effect.type === 'click_send');
  assert.deepEqual(persist.intent, {
    attempt: 1,
    promptHash: 'hash-1',
    at: 1100,
    tabId: 7,
    baseline: { userTurns: 2, assistantTurns: 2 },
    clicks: 0,
    clickedAt: null,
  });
  assert.deepEqual(next.submitIntent, persist.intent);
  assert.equal(click.attempt, 1);
  assert.equal(click.tabId, 7);
  assert.ok(hasEffect(effects, 'arm_watchdog'));
});

test('submit and click are at most once per attempt', () => {
  let machine = job();
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'e1' }, 1000).job;
  machine = reduceJob(machine, { type: 'submit_intent', eventId: 'e2', tabId: 7 }, 1100).job;

  const secondSubmit = reduceJob(machine, { type: 'submit_intent', eventId: 'e3', tabId: 7 }, 1150);
  assert.equal(secondSubmit.job.state, 'submitting');
  assert.ok(!hasEffect(secondSubmit.effects, 'click_send'));
  assert.ok(!hasEffect(secondSubmit.effects, 'persist_submit_intent'));
  assert.ok(secondSubmit.effects.some((e) => e.type === 'reject' && e.reason === 'submit_intent_already_persisted'));

  machine = reduceJob(machine, { type: 'click_sent', eventId: 'e4' }, 1200).job;
  assert.equal(machine.clickCount, 1);
  assert.equal(machine.submitIntent.clicks, 1);
  assert.equal(machine.submitIntent.clickedAt, 1200);

  const secondClick = reduceJob(machine, { type: 'click_sent', eventId: 'e5' }, 1250);
  assert.equal(secondClick.job.clickCount, 1);
  assert.equal(secondClick.job.submitIntent.clicks, 1);
  assert.ok(secondClick.effects.some((e) => e.type === 'reject' && e.reason === 'click_already_sent'));

  const orphan = reduceJob(job(), { type: 'click_sent', eventId: 'e6' }, 50);
  assert.equal(orphan.job.clickCount, 0);
  assert.ok(orphan.effects.some((e) => e.type === 'reject' && e.reason === 'click_without_submit_intent'));
});

/* -------------------------------------------------------------------------- */
/* jobs.js - deadlines and budgets                                            */
/* -------------------------------------------------------------------------- */

test('deadlineFor maps each live state to a bounded budget', () => {
  const base = createInitialJob({ id: 'j', createdAt: 1000 });
  const cases = [
    [{}, 'queued', 'queue', DEFAULT_BUDGETS.queue],
    [{ state: 'needs_tab' }, 'needs_tab', 'input', DEFAULT_BUDGETS.input],
    [{ state: 'submitting' }, 'submitting', 'input', DEFAULT_BUDGETS.input],
    [{ state: 'submitting', submitIntent: { clickedAt: 1 } }, 'submitting', 'sendAcceptance', DEFAULT_BUDGETS.sendAcceptance],
    [{ state: 'accepted' }, 'accepted', 'thinking', DEFAULT_BUDGETS.chatCeiling],
    [{ state: 'thinking' }, 'thinking', 'thinking', DEFAULT_BUDGETS.chatCeiling],
    [{ state: 'streaming' }, 'streaming', 'streaming', DEFAULT_BUDGETS.streamingStall],
    [{ state: 'settling' }, 'settling', 'settle', DEFAULT_BUDGETS.settle],
    [{ state: 'ambiguous' }, 'ambiguous', 'ambiguous', DEFAULT_BUDGETS.ambiguous],
    [{ state: 'needs_user' }, 'needs_user', 'needsUser', DEFAULT_BUDGETS.needsUser],
    [{ state: 'needs_user', task: { active: true, phase: 'needs_approval' } }, 'needs_user', 'taskApproval', DEFAULT_BUDGETS.taskApproval],
    [{ state: 'needs_user', deepResearch: { active: true } }, 'needs_user', 'taskApproval', DEFAULT_BUDGETS.taskApproval],
  ];

  for (const [patch, state, kind, budget] of cases) {
    const machine = { ...base, ...patch, state };
    const info = deadlineFor(machine, 5000);
    assert.equal(info.kind, kind, state);
    assert.equal(info.budgetMs, budget, state);
    assert.equal(info.at, 1000 + budget, state);
  }

  assert.equal(deadlineFor({ ...base, state: 'parked' }), null);
  assert.equal(deadlineFor({ ...base, state: 'completed' }), null);
  assert.equal(deadlineFor(null), null);

  const reconnect = deadlineFor({ ...base, state: 'thinking', pendingReconnect: true }, 0);
  assert.equal(reconnect.kind, 'reconnect');
  assert.equal(reconnect.budgetMs, DEFAULT_BUDGETS.reconnect);

  assert.equal(deadlineFor({ ...base, state: 'streaming', budgets: { streamingStall: 5_000 } }, 0).budgetMs, 5_000);
  assert.equal(deadlineFor({ ...base, state: 'streaming', budgets: { ceilingHard: 50_000 } }, 0).budgetMs, 50_000);
  assert.equal(deadlineFor({ ...base, state: 'accepted', budgets: { chatCeiling: 5_000 } }, 0).budgetMs, 5_000);
  assert.equal(deadlineFor({ ...base, state: 'queued', budgets: { queue: 0 } }, 0).budgetMs, 1);

  const taskInfo = deadlineFor({ ...base, surface: 'task', state: 'streaming' }, 0);
  assert.equal(taskInfo.budgetMs, DEFAULT_BUDGETS.streamingStall);
  const taskCeiling = deadlineFor({ ...base, surface: 'task', state: 'accepted' }, 0);
  assert.equal(taskCeiling.budgetMs, DEFAULT_BUDGETS.thinkingStall);
});

test('a queued job times out at its queue deadline and honours a forced expiry', () => {
  let machine = job();
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'q1' }, 1000).job;

  const early = reduceJob(machine, { type: 'deadline' }, 300_999);
  assert.equal(early.job.state, 'queued');
  assert.ok(early.effects.some((e) => e.type === 'deadline_not_due' && e.kind === 'queue'));

  const due = reduceJob(machine, { type: 'deadline' }, 301_000);
  assert.equal(due.job.state, 'timed_out');
  assert.ok(hasEffect(due.effects, 'disarm_watchdog'));

  const forced = reduceJob(machine, { type: 'deadline', expired: true }, 0);
  assert.equal(forced.job.state, 'timed_out');
});

test('accepted work that times out is partial only when an answer was extracted', () => {
  let machine = acceptedJob();
  machine = reduceJob(machine, { type: 'streaming', eventId: 's1' }, 1400).job;

  const empty = reduceJob(machine, { type: 'deadline' }, 1400 + 120_000);
  assert.equal(empty.job.state, 'timed_out');

  const withAnswer = reduceJob(machine, { type: 'extract', eventId: 'x1', answer: '42' }, 1450).job;
  const partial = reduceJob(withAnswer, { type: 'deadline' }, 1450 + 120_000);
  assert.equal(partial.job.state, 'partial');
  assert.equal(partial.job.result.answer, '42');
});

/* -------------------------------------------------------------------------- */
/* jobs.js - ambiguity, retry and cancel                                      */
/* -------------------------------------------------------------------------- */

test('an unconfirmed click becomes ambiguous and is never auto-resent', () => {
  let machine = submittedJob();

  const { job: ambiguous, effects } = reduceJob(machine, { type: 'deadline' }, 1200 + 15_000);
  assert.equal(ambiguous.state, 'ambiguous');
  assert.equal(ambiguous.ambiguousReason, 'acceptance_timeout');
  assert.ok(!hasEffect(effects, 'click_send'));
  assert.ok(hasEffect(effects, 'reconcile_submit'));
  assert.ok(hasEffect(effects, 'persist_ambiguous'));

  const duplicate = reduceJob(ambiguous, { type: 'ambiguous', eventId: 'amb-2' }, 20_000);
  assert.equal(duplicate.job.state, 'ambiguous');
  assert.ok(hasEffect(duplicate.effects, 'reconcile_submit'));
  assert.ok(!hasEffect(duplicate.effects, 'click_send'));

  const noRegenerate = reduceJob(ambiguous, { type: 'retry' }, 21_000);
  assert.equal(noRegenerate.job.attempt, 1);
  assert.equal(noRegenerate.job.state, 'ambiguous');
  assert.ok(noRegenerate.effects.some((e) => e.type === 'retry_requires_regenerate'));

  const timedOut = reduceJob(ambiguous, { type: 'deadline' }, 16_200 + 120_000);
  assert.equal(timedOut.job.state, 'timed_out');
  const late = reduceJob(timedOut.job, { type: 'completed', eventId: 'late', resultId: 'r-late' }, 200_000);
  assert.equal(late.job.state, 'timed_out');
  assert.ok(late.effects.some((e) => e.type === 'ack_late_result'));
});

test('explicit retry is capped and requires regenerate after a click', () => {
  let machine = submittedJob();
  machine = reduceJob(machine, { type: 'deadline' }, 16_200).job;
  assert.equal(machine.state, 'ambiguous');

  const retried = reduceJob(machine, { type: 'retry', regenerate: true }, 17_000);
  assert.equal(retried.job.state, 'queued');
  assert.equal(retried.job.attempt, 2);
  assert.equal(retried.job.submitIntent, null);
  assert.equal(retried.job.acceptedAt, null);
  assert.ok(!hasEffect(retried.effects, 'click_send'));
  assert.ok(retried.effects.some((e) => e.type === 'reset_turn' && e.attempt === 2));
  assert.ok(retried.effects.some((e) => e.type === 'click_regenerate' && e.attempt === 2));

  const resubmitted = reduceJob(retried.job, { type: 'submit_intent', eventId: 're-submit', tabId: 8 }, 18_000);
  assert.equal(resubmitted.job.state, 'submitting');
  assert.equal(resubmitted.job.attempt, 2);
  assert.ok(resubmitted.effects.some((e) => e.type === 'click_send' && e.attempt === 2));

  const capped = reduceJob(resubmitted.job, { type: 'retry', regenerate: true }, 19_000);
  assert.equal(capped.job.attempt, 2);
  assert.ok(capped.effects.some((e) => e.type === 'retry_exhausted' && e.maxAttempts === 2));
});

test('transport loss or a non-definitive failure after a click is ambiguous', () => {
  const machine = submittedJob();

  const lost = reduceJob(machine, { type: 'transport_lost' }, 13_000);
  assert.equal(lost.job.state, 'ambiguous');
  assert.equal(lost.job.ambiguousReason, 'transport_lost');
  assert.equal(lost.job.pendingReconnect, true);
  assert.ok(!hasEffect(lost.effects, 'click_send'));

  const unknown = reduceJob(machine, { type: 'fail', code: 'network' }, 13_000);
  assert.equal(unknown.job.state, 'ambiguous');
  assert.equal(unknown.job.ambiguousReason, 'submit_outcome_unknown');

  const definitive = reduceJob(machine, { type: 'fail', code: 'network', definitive: true }, 13_000);
  assert.equal(definitive.job.state, 'failed');
  assert.equal(definitive.job.errorCode, 'network');
});

test('cancel is monotonic and late results are only acknowledged', () => {
  const cancelled = reduceJob(submittedJob(), { type: 'cancel', reason: 'operator' }, 1300);
  assert.equal(cancelled.job.state, 'cancelled');
  assert.equal(cancelled.job.cancelRequested, true);
  assert.equal(cancelled.job.cancelReason, 'operator');
  assert.ok(hasEffect(cancelled.effects, 'request_stop'));
  assert.ok(hasEffect(cancelled.effects, 'ignore_late_results'));
  assert.ok(hasEffect(cancelled.effects, 'disarm_watchdog'));

  const snapshot = JSON.stringify(cancelled.job);
  const late = reduceJob(cancelled.job, { type: 'completed', eventId: 'late-1', resultId: 'r-late' }, 1400);
  assert.equal(late.job.state, 'cancelled');
  assert.equal(JSON.stringify(late.job), snapshot);
  assert.ok(late.effects.some((e) => e.type === 'ack_late_result' && e.resultId === 'r-late'));
  assert.ok(!hasEffect(late.effects, 'persist_result'));

  const again = reduceJob(cancelled.job, { type: 'cancel' }, 1500);
  assert.ok(again.effects.some((e) => e.type === 'ack_cancel'));

  const needs = reduceJob(cancelled.job, { type: 'needs_user', reason: 'x' }, 1600);
  assert.equal(needs.job.state, 'cancelled');
  assert.ok(hasEffect(needs.effects, 'ack_late_result'));
});

/* -------------------------------------------------------------------------- */
/* jobs.js - terminal immutability and dedupe                                 */
/* -------------------------------------------------------------------------- */

test('terminal jobs are immutable and late results are acked', () => {
  let machine = acceptedJob();
  machine = reduceJob(machine, { type: 'completed', eventId: 'done', resultId: 'r1' }, 2000).job;
  assert.equal(machine.state, 'completed');
  assert.equal(machine.resultId, 'r1');
  assert.equal(machine.result.state, 'completed');

  const frozen = JSON.stringify(machine);
  const lateEvents = [
    { type: 'completed', resultId: 'r2' },
    { type: 'partial' },
    { type: 'accepted' },
    { type: 'streaming' },
    { type: 'fail' },
    { type: 'timed_out' },
    { type: 'task_progress' },
  ];
  for (const [index, event] of lateEvents.entries()) {
    const out = reduceJob(machine, { ...event, eventId: `late-${index}` }, 3000 + index);
    assert.equal(out.job.state, 'completed', event.type);
    assert.equal(JSON.stringify(out.job), frozen, event.type);
    assert.ok(hasEffect(out.effects, 'ack_late_result'), event.type);
  }

  const duplicate = reduceJob(machine, { type: 'completed', eventId: 'done', resultId: 'r1' }, 4000);
  assert.equal(duplicate.job, machine);
  assert.deepEqual(duplicate.effects, []);

  const ack = reduceJob(machine, { type: 'ack', resultId: 'r1' }, 5000);
  assert.ok(ack.effects.some((e) => e.type === 'drop_result' && e.resultId === 'r1'));

  const retry = reduceJob(machine, { type: 'retry' }, 6000);
  assert.ok(retry.effects.some((e) => e.type === 'reject' && e.reason === 'terminal_immutable'));
  const cancel = reduceJob(machine, { type: 'cancel' }, 7000);
  assert.ok(cancel.effects.some((e) => e.type === 'ack_cancel'));
  const reconnect = reduceJob(machine, { type: 'reconnect', inflightIds: ['gj_1'] }, 8000);
  assert.ok(reconnect.effects.some((e) => e.type === 'ack_result' && e.terminal === true));
});

test('duplicate events are complete no-ops', () => {
  let machine = job();
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'dup-1' }, 1000).job;

  const again = reduceJob(machine, { type: 'enqueue', eventId: 'dup-1' }, 1010);
  assert.equal(again.job, machine);
  assert.deepEqual(again.effects, []);

  const seq1 = reduceJob(machine, { type: 'tab_ready', requestId: 'req-1', seq: 1, tabId: 9 }, 1020);
  const seq1Again = reduceJob(seq1.job, { type: 'tab_ready', requestId: 'req-1', seq: 1, tabId: 9 }, 1030);
  assert.equal(seq1Again.job, seq1.job);
  assert.deepEqual(seq1Again.effects, []);

  const seq2 = reduceJob(seq1Again.job, { type: 'tab_ready', requestId: 'req-1', seq: 2, tabId: 10 }, 1040);
  assert.equal(seq2.job.tabId, 10);
  assert.equal(seq2.job.lastSeq['req-1'], 2);
});

/* -------------------------------------------------------------------------- */
/* jobs.js - epoch and lease fencing                                          */
/* -------------------------------------------------------------------------- */

test('epoch and lease fencing rejects stale or future events', () => {
  const machine = job({ epoch: 2 });

  const stale = reduceJob(machine, { type: 'enqueue', eventId: 'e-stale', epoch: 1 }, 1000);
  assert.equal(stale.job.state, 'queued');
  assert.equal(stale.job.epoch, 2);
  assert.ok(stale.effects.some((e) => e.type === 'reject' && e.reason === 'stale_epoch'));

  const future = reduceJob(machine, { type: 'enqueue', eventId: 'e-future', epoch: 3 }, 1000);
  assert.ok(future.effects.some((e) => e.type === 'reject' && e.reason === 'future_epoch'));

  const fenced = reduceJob(machine, { type: 'epoch_fence', eventId: 'e-fence', epoch: 3 }, 1100);
  assert.equal(fenced.job.epoch, 3);
  assert.ok(fenced.effects.some((e) => e.type === 'reconcile_after_fence' && e.epoch === 3));
  assert.ok(hasEffect(fenced.effects, 'arm_watchdog'));

  const older = reduceJob(machine, { type: 'epoch_fence', epoch: 1 }, 1100);
  assert.ok(older.effects.some((e) => e.type === 'reject' && e.reason === 'stale_epoch'));
  const same = reduceJob(machine, { type: 'epoch_fence', epoch: 2 }, 1100);
  assert.ok(same.effects.some((e) => e.type === 'note_epoch' && e.epoch === 2));

  const granted = reduceJob(machine, { type: 'lease', eventId: 'l1', owner: 'worker-a', ttlMs: 1000 }, 100);
  assert.equal(granted.job.lease.owner, 'worker-a');
  assert.equal(granted.job.lease.epoch, 2);
  assert.equal(granted.job.lease.expiresAt, 1100);
  assert.ok(granted.effects.some((e) => e.type === 'lease_granted' && e.owner === 'worker-a'));

  const held = reduceJob(granted.job, { type: 'enqueue', eventId: 'e-held', lease: { owner: 'worker-b', epoch: 2 } }, 200);
  assert.ok(held.effects.some((e) => e.type === 'reject' && e.reason === 'stale_lease'));

  const renewed = reduceJob(granted.job, { type: 'lease', eventId: 'l2', owner: 'worker-a', ttlMs: 500 }, 200);
  assert.equal(renewed.job.lease.expiresAt, 700);

  const expired = reduceJob(granted.job, { type: 'enqueue', eventId: 'e-expired', lease: { owner: 'worker-a', epoch: 2 } }, 1200);
  assert.ok(expired.effects.some((e) => e.type === 'reject' && e.reason === 'stale_lease'));

  const mismatched = reduceJob(granted.job, { type: 'enqueue', eventId: 'e-mismatch', lease: { owner: 'worker-a', epoch: 3 } }, 200);
  assert.ok(mismatched.effects.some((e) => e.type === 'reject' && e.reason === 'stale_lease'));

  const none = reduceJob(machine, { type: 'enqueue', eventId: 'e-none', lease: 'worker-a' }, 100);
  assert.ok(none.effects.some((e) => e.type === 'reject' && e.reason === 'stale_lease'));

  const released = reduceJob(granted.job, { type: 'lease', eventId: 'l3', release: true, owner: 'worker-a' }, 300);
  assert.equal(released.job.lease, null);
  assert.ok(released.effects.some((e) => e.type === 'lease_released'));
});

/* -------------------------------------------------------------------------- */
/* jobs.js - reconnect                                                       */
/* -------------------------------------------------------------------------- */

test('reconnect resumes inflight jobs and fails state_lost otherwise', () => {
  const machine = acceptedJob();

  const resumed = reduceJob(machine, { type: 'reconnect', eventId: 'rc1', inflightIds: ['gj_1'] }, 2000);
  assert.equal(resumed.job.state, 'accepted');
  assert.equal(resumed.job.lastReconnectAt, 2000);
  assert.ok(resumed.effects.some((e) => e.type === 'resume_inflight' && e.id === 'gj_1'));

  const objectIds = reduceJob(machine, { type: 'reconnect', inflightIds: [{ id: 'gj_1' }] }, 2100);
  assert.ok(objectIds.effects.some((e) => e.type === 'resume_inflight'));

  const lost = reduceJob(machine, { type: 'reconnect', eventId: 'rc2', inflightIds: ['other'] }, 2200);
  assert.equal(lost.job.state, 'failed');
  assert.equal(lost.job.errorCode, 'extension_state_lost');
  assert.equal(lost.job.result.error.code, 'extension_state_lost');
  assert.ok(hasEffect(lost.effects, 'disarm_watchdog'));

  const unverified = reduceJob(machine, { type: 'reconnect' }, 2300);
  assert.equal(unverified.job.state, 'accepted');
  assert.equal(unverified.job.pendingReconnect, true);
  assert.ok(hasEffect(unverified.effects, 'reconnect_unverified'));

  let parked = job();
  parked = reduceJob(parked, { type: 'park', eventId: 'p1' }, 1000).job;
  assert.equal(parked.state, 'parked');
  const reconciled = reduceJob(parked, { type: 'reconnect', inflightIds: [] }, 2000);
  assert.equal(reconciled.job.state, 'parked');
  assert.ok(hasEffect(reconciled.effects, 'reconcile_parked'));
});

/* -------------------------------------------------------------------------- */
/* jobs.js - Deep Research                                                   */
/* -------------------------------------------------------------------------- */

test('Deep Research parks for approval, approves, auto-starts and resumes', () => {
  let machine = job();
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'e1' }, 1000).job;

  const planned = reduceJob(machine, { type: 'deep_research_plan', eventId: 'dr1', plan: { steps: 2 } }, 1100);
  assert.equal(planned.job.state, 'needs_user');
  assert.equal(planned.job.deepResearch.active, true);
  assert.equal(planned.job.deepResearch.phase, 'needs_approval');
  assert.deepEqual(planned.job.deepResearch.plan, { steps: 2 });
  assert.equal(planned.job.resumeState, 'queued');
  assert.ok(planned.effects.some((e) => e.type === 'notify_needs_approval'));
  assert.ok(hasEffect(planned.effects, 'arm_watchdog'));

  const approved = reduceJob(planned.job, { type: 'approve', eventId: 'dr2' }, 1200);
  assert.equal(approved.job.state, 'thinking');
  assert.equal(approved.job.deepResearch.phase, 'approved');
  assert.ok(approved.effects.some((e) => e.type === 'click_start_research'));

  const parked = reduceJob(planned.job, { type: 'deadline' }, 1100 + DEFAULT_BUDGETS.taskApproval);
  assert.equal(parked.job.state, 'parked');
  assert.equal(parked.job.deepResearch.phase, 'parked');
  assert.equal(parked.job.parkedReason, 'approval_timeout');
  assert.ok(parked.effects.some((e) => e.type === 'persist_parked'));
  assert.ok(parked.effects.some((e) => e.type === 'notify_parked'));
  assert.ok(hasEffect(parked.effects, 'disarm_watchdog'));

  const ignored = reduceJob(parked.job, { type: 'deadline' }, 2_000_000);
  assert.equal(ignored.job.state, 'parked');
  assert.ok(ignored.effects.some((e) => e.type === 'ignore_deadline' && e.reason === 'parked'));

  const resumed = reduceJob(parked.job, { type: 'resume_parked', eventId: 'dr3' }, 2_000_100);
  assert.equal(resumed.job.state, 'needs_user');
  assert.equal(resumed.job.deepResearch.phase, 'running');
  assert.ok(hasEffect(resumed.effects, 'reconcile_parked'));

  // Auto-start without an approval is observed and flagged for review.
  let unapproved = job();
  unapproved = reduceJob(unapproved, { type: 'deep_research_plan', eventId: 'dr4' }, 1000).job;
  const auto = reduceJob(unapproved, { type: 'auto_start', eventId: 'dr5' }, 1100);
  assert.equal(auto.job.state, 'thinking');
  assert.equal(auto.job.deepResearch.phase, 'auto_started');
  assert.equal(auto.job.deepResearch.autoStarted, true);
  assert.equal(auto.job.deepResearch.unapprovedAutoStart, true);
  assert.ok(auto.effects.some((e) => e.type === 'surface_needs_review'));

  const autoPlan = reduceJob(acceptedJob(), { type: 'deep_research_plan', eventId: 'dr6', autoStart: true }, 1400);
  assert.equal(autoPlan.job.deepResearch.phase, 'auto_started');
  assert.ok(autoPlan.effects.some((e) => e.type === 'note_auto_start'));
});

test('approval on a parked job is rejected until resume_parked, then approves', () => {
  let machine = job();
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'pa1' }, 1000).job;
  machine = reduceJob(machine, { type: 'deep_research_plan', eventId: 'pa2' }, 1100).job;
  machine = reduceJob(machine, { type: 'park', eventId: 'pa3', reason: 'approval_timeout' }, 1200).job;
  assert.equal(machine.state, 'parked');
  assert.equal(machine.deepResearch.phase, 'parked');
  assert.equal(machine.deepResearch.needsApproval, true);

  // A parked job has no observation session: approve must not mark the plan
  // approved while the machine stays parked (it would lose the resume target).
  const rejected = reduceJob(machine, { type: 'approve', eventId: 'pa4' }, 1300);
  assert.equal(rejected.job.state, 'parked');
  assert.equal(rejected.job.deepResearch.phase, 'parked');
  assert.equal(rejected.job.deepResearch.needsApproval, true);
  assert.equal(rejected.job.deepResearch.approvedAt, null);
  assert.ok(rejected.effects.some((e) => e.type === 'reject' && e.reason === 'parked_requires_resume'));
  assert.ok(!hasEffect(rejected.effects, 'click_start_research'));

  const resumed = reduceJob(machine, { type: 'resume_parked', eventId: 'pa5' }, 1400);
  assert.equal(resumed.job.state, 'needs_user');
  assert.equal(resumed.job.parkedReason, null);
  assert.equal(resumed.job.resumeState, null);
  assert.ok(hasEffect(resumed.effects, 'reconcile_parked'));
  assert.ok(hasEffect(resumed.effects, 'arm_watchdog'));

  const approved = reduceJob(resumed.job, { type: 'approve', eventId: 'pa6' }, 1500);
  assert.equal(approved.job.state, 'thinking');
  assert.equal(approved.job.deepResearch.phase, 'approved');
  assert.equal(approved.job.deepResearch.needsApproval, false);
  assert.equal(approved.job.deepResearch.approvedAt, 1500);
  assert.ok(approved.effects.some((e) => e.type === 'click_start_research'));
  assert.ok(hasEffect(approved.effects, 'arm_watchdog'));

  const duplicate = reduceJob(approved.job, { type: 'approve', eventId: 'pa7' }, 1600);
  assert.equal(duplicate.job.state, 'thinking');
  assert.ok(duplicate.effects.some((e) => e.type === 'reject' && e.reason === 'nothing_to_approve'));
  assert.ok(!hasEffect(duplicate.effects, 'click_start_research'));
});

test('an observed task start records the approval metadata', () => {
  let machine = job({ surface: 'task' });
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'ob1' }, 1000).job;
  machine = reduceJob(machine, { type: 'task_started', eventId: 'ob2', taskId: 'task-1' }, 1100).job;
  machine = reduceJob(machine, { type: 'task_running', eventId: 'ob3' }, 1200).job;
  machine = reduceJob(machine, { type: 'task_needs_approval', eventId: 'ob4' }, 1300).job;

  // Gemini started the run itself while the content session was observing it:
  // the approve event is recorded but the page click was not ours.
  const observedMachine = {
    ...machine,
    state: 'thinking',
    task: { ...machine.task, phase: 'running' },
  };
  const observed = reduceJob(observedMachine, { type: 'approve', eventId: 'ob5', observed: true }, 1400);
  assert.equal(observed.job.state, 'thinking');
  assert.equal(observed.job.task.phase, 'running');
  assert.equal(observed.job.task.needsApproval, false);
  assert.equal(observed.job.task.approvedAt, 1400);
  assert.ok(observed.effects.some((e) => e.type === 'approve_task' && e.taskId === 'task-1'));
});

/* -------------------------------------------------------------------------- */
/* jobs.js - task surface                                                    */
/* -------------------------------------------------------------------------- */

test('task surface waits for approval and completes only on positive evidence', () => {
  let machine = job({ surface: 'task' });
  machine = reduceJob(machine, { type: 'enqueue', eventId: 't1' }, 1000).job;

  const started = reduceJob(machine, { type: 'task_started', eventId: 't2', taskId: 'task-1', handle: 'h-1' }, 1100);
  assert.equal(started.job.state, 'accepted');
  assert.equal(started.job.acceptedAt, 1100);
  assert.equal(started.job.task.active, true);
  assert.equal(started.job.task.phase, 'running');
  assert.equal(started.job.task.handle, 'h-1');

  const running = reduceJob(started.job, { type: 'task_running', eventId: 't3' }, 1200);
  assert.equal(running.job.state, 'thinking');

  const approval = reduceJob(running.job, { type: 'task_needs_approval', eventId: 't4', plan: { tool: 'vm' } }, 1300);
  assert.equal(approval.job.state, 'needs_user');
  assert.equal(approval.job.task.phase, 'needs_approval');
  assert.ok(approval.effects.some((e) => e.type === 'notify_task_approval' && e.taskId === 'task-1'));

  const auto = reduceJob(approval.job, { type: 'auto_start', eventId: 't5' }, 1400);
  assert.equal(auto.job.state, 'needs_user');
  assert.ok(auto.effects.some((e) => e.type === 'reject' && e.reason === 'task_requires_explicit_approval'));
  assert.ok(auto.effects.some((e) => e.type === 'surface_needs_review'));

  const approved = reduceJob(approval.job, { type: 'approve', eventId: 't6' }, 1500);
  assert.equal(approved.job.state, 'thinking');
  assert.equal(approved.job.task.phase, 'running');
  assert.ok(approved.effects.some((e) => e.type === 'approve_task' && e.taskId === 'task-1'));

  const rejected = reduceJob(approved.job, { type: 'task_complete', eventId: 't7' }, 1600);
  assert.notEqual(rejected.job.state, 'completed');
  assert.ok(rejected.effects.some((e) => e.type === 'reject' && e.reason === 'no_positive_evidence'));

  const artifact = reduceJob(
    approved.job,
    { type: 'task_artifact', eventId: 't8', artifact: { kind: 'report', path: '/tmp/report.md' } },
    1700,
  );
  assert.equal(artifact.job.task.artifacts.length, 1);
  assert.ok(artifact.effects.some((e) => e.type === 'persist_artifact'));

  const progress = reduceJob(artifact.job, { type: 'task_progress', eventId: 't9', progress: 50 }, 1750);
  assert.equal(progress.job.task.progress, 50);
  assert.ok(progress.effects.some((e) => e.type === 'note_task_progress'));

  const done = reduceJob(artifact.job, { type: 'task_complete', eventId: 't10', positive: true }, 1800);
  assert.equal(done.job.state, 'completed');
  assert.equal(done.job.task.phase, 'complete');
  assert.equal(done.job.result.artifacts.length, 1);
  assert.ok(hasEffect(done.effects, 'disarm_watchdog'));

  const detached = reduceJob(started.job, { type: 'task_detached', eventId: 't11' }, 1300);
  assert.equal(detached.job.state, 'parked');
  assert.equal(detached.job.task.phase, 'detached');
  assert.ok(detached.effects.some((e) => e.type === 'persist_parked'));

  // Task events are scoped to the task surface and need a running task.
  const mismatch = reduceJob(job(), { type: 'task_started' }, 1000);
  assert.ok(mismatch.effects.some((e) => e.type === 'reject' && e.reason === 'surface_mismatch'));
  const early = reduceJob(machine, { type: 'task_running', eventId: 't12' }, 1200);
  assert.ok(early.effects.some((e) => e.type === 'reject' && e.reason === 'task_not_started'));
});

test('task failure is partial when an answer exists and failed otherwise', () => {
  let machine = job({ surface: 'task' });
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'f1' }, 1000).job;
  machine = reduceJob(machine, { type: 'task_started', eventId: 'f2', taskId: 'task-2' }, 1100).job;
  machine = reduceJob(machine, { type: 'extract', eventId: 'f3', answer: 'half' }, 1200).job;

  const failed = reduceJob(machine, { type: 'task_failed', eventId: 'f4', code: 'vm_error' }, 1300);
  assert.equal(failed.job.state, 'partial');
  assert.equal(failed.job.result.reason, 'vm_error');
  assert.equal(failed.job.result.answer, 'half');

  let bare = job({ surface: 'task' });
  bare = reduceJob(bare, { type: 'enqueue', eventId: 'g1' }, 1000).job;
  bare = reduceJob(bare, { type: 'task_started', eventId: 'g2', taskId: 'task-3' }, 1100).job;
  const hardFail = reduceJob(bare, { type: 'task_failed', eventId: 'g3', code: 'vm_error' }, 1200);
  assert.equal(hardFail.job.state, 'failed');
  assert.equal(hardFail.job.errorCode, 'vm_error');
});

/* -------------------------------------------------------------------------- */
/* jobs.js - stop/partial and completion predicate                            */
/* -------------------------------------------------------------------------- */

test('stopped or partial output never completes', () => {
  const completeEvidence = Object.fromEntries(COMPLETION_CHECKS.map((key) => [key, true]));
  assert.equal(evaluateCompletion(completeEvidence).ok, true);

  const stopped = evaluateCompletion({ ...completeEvidence, stopped: true });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.stopped, true);

  const partial = evaluateCompletion({ ...completeEvidence, partial: true });
  assert.equal(partial.ok, false);
  assert.equal(partial.stopped, true);

  const missing = evaluateCompletion({ ...completeEvidence, answerNonEmpty: false });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['answerNonEmpty']);

  let machine = acceptedJob();
  machine = reduceJob(machine, { type: 'streaming', eventId: 's1' }, 1400).job;

  const stoppedResult = reduceJob(
    machine,
    { type: 'completed', eventId: 's2', predicate: { ...completeEvidence, stopped: true } },
    1500,
  );
  assert.equal(stoppedResult.job.state, 'partial');
  assert.ok(stoppedResult.job.flags.includes('stopped'));
  assert.equal(stoppedResult.job.result.state, 'partial');
  assert.ok(hasEffect(stoppedResult.effects, 'disarm_watchdog'));

  const rejected = reduceJob(
    machine,
    { type: 'completed', eventId: 's3', predicate: { ...completeEvidence, finishMarker: false } },
    1500,
  );
  assert.equal(rejected.job.state, 'streaming');
  assert.ok(rejected.effects.some((e) => e.type === 'completion_rejected'));

  const explicit = reduceJob(machine, { type: 'partial', eventId: 's4', reason: 'stopped' }, 1500);
  assert.equal(explicit.job.state, 'partial');
  assert.ok(explicit.job.flags.includes('stopped'));

  const lateComplete = reduceJob(explicit.job, { type: 'completed', eventId: 's5' }, 1600);
  assert.equal(lateComplete.job.state, 'partial');
  assert.ok(hasEffect(lateComplete.effects, 'ack_late_result'));
});

test('completion before acceptance is rejected and reconciled', () => {
  let machine = job();
  machine = reduceJob(machine, { type: 'enqueue', eventId: 'c1' }, 1000).job;
  const out = reduceJob(machine, { type: 'completed', eventId: 'c2' }, 1100);
  assert.equal(out.job.state, 'queued');
  assert.ok(out.effects.some((e) => e.type === 'reject' && e.reason === 'completion_before_acceptance'));
  assert.ok(hasEffect(out.effects, 'reconcile_submit'));

  // A reconciled completion is allowed from a state that cannot carry
  // acceptance evidence (for example a parked job recovered after a restart).
  const parked = reduceJob(machine, { type: 'park', eventId: 'c3' }, 1150).job;
  assert.equal(parked.state, 'parked');
  const reconciled = reduceJob(parked, { type: 'completed', eventId: 'c4', reconciled: true }, 1200);
  assert.equal(reconciled.job.state, 'completed');
});

/* -------------------------------------------------------------------------- */
/* jobs.js - turn FSM, effects invariant, purity                              */
/* -------------------------------------------------------------------------- */

test('the turn FSM mirrors the job FSM and stays terminal', () => {
  let turn = createTurnState({ id: 'turn-1', conversationId: 'gc_9', baseline: { userTurns: 1, assistantTurns: 1 } });
  assert.equal(turn.state, 'idle');

  let out = reduceTurn(turn, { type: 'submit_intent', eventId: 'u1', tabId: 4 }, 100);
  assert.equal(out.turn.state, 'submitting');
  assert.ok(hasEffect(out.effects, 'persist_submit_intent'));
  assert.ok(hasEffect(out.effects, 'click_send'));

  out = reduceTurn(out.turn, { type: 'click_sent', eventId: 'u2' }, 200);
  out = reduceTurn(out.turn, { type: 'accepted', eventId: 'u3', positive: true }, 300);
  assert.equal(out.turn.state, 'accepted');

  out = reduceTurn(out.turn, { type: 'deadline' }, 300 + DEFAULT_BUDGETS.chatCeiling);
  assert.equal(out.turn.state, 'timed_out');

  const late = reduceTurn(out.turn, { type: 'completed', eventId: 'u4' }, 200_000);
  assert.equal(late.turn.state, 'timed_out');
  assert.ok(hasEffect(late.effects, 'ack_late_result'));
});

test('every applied event carries exactly one watchdog effect', () => {
  const results = [];
  let machine = job();
  const events = [
    { type: 'enqueue', eventId: 'w1' },
    { type: 'submit_intent', eventId: 'w2', tabId: 1 },
    { type: 'click_sent', eventId: 'w3' },
    { type: 'accepted', eventId: 'w4', positive: true },
    { type: 'streaming', eventId: 'w5' },
    { type: 'park', eventId: 'w6' },
    { type: 'cancel', eventId: 'w7' },
  ];
  let now = 1000;
  for (const event of events) {
    const out = reduceJob(machine, event, now);
    results.push(out);
    machine = out.job;
    now += 100;
  }

  for (const { job: next, effects } of results) {
    const watchdogEffects = effects.filter((e) => e.type === 'arm_watchdog' || e.type === 'disarm_watchdog');
    assert.equal(watchdogEffects.length, 1, `${next.state}: ${effectTypes(effects)}`);
    if (isTerminal(next.state) || next.state === 'parked') {
      assert.equal(watchdogEffects[0].type, 'disarm_watchdog', next.state);
    } else {
      assert.equal(watchdogEffects[0].type, 'arm_watchdog', next.state);
      assert.ok(watchdogEffects[0].at >= now - events.length * 100, 'deadline has an absolute time');
    }
  }
});

test('reducers never mutate their input state', () => {
  const machine = deepFreeze(acceptedJob());
  const before = JSON.stringify(machine);
  const event = deepFreeze({ type: 'streaming', eventId: 'mut-1' });
  const out = reduceJob(machine, event, 1500);
  assert.equal(out.job.state, 'streaming');
  assert.equal(JSON.stringify(machine), before);
  assert.notEqual(out.job, machine);

  const queued = deepFreeze(job());
  const queuedBefore = JSON.stringify(queued);
  reduceJob(queued, { type: 'deadline' }, 0);
  assert.equal(JSON.stringify(queued), queuedBefore);
});

test('the reducers never touch timers or the clock', () => {
  const run = () => {
    let machine = job();
    machine = reduceJob(machine, { type: 'enqueue', eventId: 'n1' }, 1000).job;
    machine = reduceJob(machine, { type: 'submit_intent', eventId: 'n2', tabId: 1 }, 1100).job;
    machine = reduceJob(machine, { type: 'click_sent', eventId: 'n3' }, 1200).job;
    machine = reduceJob(machine, { type: 'accepted', eventId: 'n4', positive: true }, 1300).job;
    machine = reduceJob(machine, { type: 'streaming', eventId: 'n5' }, 1400).job;
    machine = reduceJob(machine, { type: 'extract', eventId: 'n6', answer: 'a' }, 1500).job;
    machine = reduceJob(machine, { type: 'deadline' }, 200_000).job;

    let turn = createTurnState({ id: 't' });
    turn = reduceTurn(turn, { type: 'submit_intent', eventId: 'n7' }, 100).turn;
    turn = reduceTurn(turn, { type: 'click_sent', eventId: 'n8' }, 200).turn;
    return { machine, turn };
  };

  const result = withThrowingTimers(() => withThrowingClock(run));
  assert.equal(result.machine.state, 'partial');
  assert.equal(result.turn.state, 'submitting');
});
