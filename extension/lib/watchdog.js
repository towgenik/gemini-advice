// gemini-advice watchdog: one-shot failure deadlines for the service worker.
//
// The watchdog only ever reports expiry. It never reports completion success:
// every deadline payload has `kind: "deadline"`, `status: "expired"` and
// `success: false`, and completion authority stays with the Gemini turn
// predicate (`completion.js`) and the job reducer (`jobs.js`).
//
// Backends:
// - chrome.alarms / browser.alarms for durable deadlines (the API minimum is
//   30 s, so alarms are coarse but survive service-worker termination).
// - one injected one-shot `setTimeout` for short deadlines (10-15 s budgets
//   such as send acceptance or settling), because an alarm cannot fire soon
//   enough. A short deadline also arms its alarm backstop when available, so
//   a killed worker still gets woken at the alarm minimum.
//
// Nothing here polls: every timer and alarm is armed once and is cleared when
// it fires, is cancelled, or is replaced. No `setInterval` exists in this file.
//
// API summary:
//   createWatchdog(options) -> Watchdog
//   watchdog.arm(name, delayMs, onExpire, options) -> handle
//   watchdog.arm({name, afterMs, onExpire, signal, alarm, timer}) -> handle
//   watchdog.scheduleDeadline(...)  // alias for arm
//   watchdog.reset(...)            // alias for arm (replaces an existing name)
//   watchdog.scheduleShort(name, ms, fn, {signal}) -> cancel()
//   watchdog.handleAlarm(alarm)    // call from alarms.onAlarm (or use listen)
//   watchdog.cancel(name) / cancelAll() / pending() / dispose()

export const WATCHDOG_ALARM_PREFIX = 'watchdog:';
export const DEFAULT_ALARM_MIN_DELAY_MS = 30_000;
export const MAX_TIMER_DELAY_MS = 2_147_483_647; // largest 32-bit signed delay

/**
 * Typed error raised by the watchdog. `code` is stable for callers and tests;
 * `cause` keeps the underlying storage/scheduler error when there is one.
 */
export class WatchdogError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'WatchdogError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.details !== undefined) this.details = options.details;
  }
}

/**
 * Resolve the alarms area the same way the rest of the extension resolves its
 * API: `globalThis.browser ?? globalThis.chrome`.
 */
export function resolveAlarmsApi(scope = globalThis) {
  const api = scope.browser ?? scope.chrome;
  return api?.alarms ?? null;
}

/**
 * True only for a watchdog expiry payload. Consumers can use this to keep a
 * watchdog result from being mistaken for a completion result.
 */
export function isDeadlineExpiry(info) {
  return Boolean(
    info &&
      typeof info === 'object' &&
      (info.kind === 'deadline' || info.kind === 'short-deadline') &&
      info.status === 'expired' &&
      info.success === false,
  );
}

function isDelay(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeDelay(value, label = 'delayMs') {
  if (!isDelay(value)) {
    throw new WatchdogError('invalid_delay', `${label} must be a finite number >= 0`);
  }
  return value;
}

function normalizeName(value, label = 'name') {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WatchdogError('invalid_name', `${label} must be a non-empty string`);
  }
  return value;
}

function defaultOnError(error) {
  const console = globalThis.console;
  if (console && typeof console.error === 'function') {
    console.error('[gemini-advice watchdog]', error);
  }
}

function normalizeScheduler(scheduler) {
  if (scheduler === false || scheduler === null) return null;

  if (scheduler === undefined) {
    if (typeof globalThis.setTimeout !== 'function') return null;
    return {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (id) => globalThis.clearTimeout(id),
    };
  }

  if (typeof scheduler !== 'object' || typeof scheduler.setTimeout !== 'function') {
    throw new WatchdogError('invalid_scheduler', 'scheduler must provide setTimeout(fn, ms)');
  }

  return {
    setTimeout: (fn, ms) => scheduler.setTimeout(fn, ms),
    clearTimeout: (id) => {
      if (typeof scheduler.clearTimeout === 'function') scheduler.clearTimeout(id);
    },
  };
}

function normalizeDeadlineSpec(nameOrSpec, delayMs, onExpire, options) {
  let spec;
  if (nameOrSpec && typeof nameOrSpec === 'object') {
    spec = { ...nameOrSpec };
  } else {
    spec = { ...(options ?? {}), name: nameOrSpec, delayMs, onExpire };
  }

  const name = normalizeName(spec.name);
  const delay = normalizeDelay(spec.delayMs ?? spec.afterMs ?? spec.ms, 'delayMs');

  if (typeof spec.onExpire !== 'function') {
    throw new WatchdogError('invalid_callback', 'onExpire must be a function');
  }

  return {
    name,
    delayMs: delay,
    onExpire: spec.onExpire,
    signal: spec.signal ?? null,
    alarm: spec.alarm ?? 'auto',
    timer: spec.timer ?? 'auto',
  };
}

/**
 * One-shot deadline registry. All deadlines are named; re-arming a name
 * replaces (and cancels) the previous deadline of that name.
 */
export class Watchdog {
  #alarms;
  #scheduler;
  #now;
  #alarmMinDelayMs;
  #shortDeadlineMaxMs;
  #namespace;
  #onError;
  #onUnknownAlarm;
  #entries = new Map();
  #shorts = new Map();
  #alarmSchedule = new Map();
  #attached = false;
  #alarmListener = null;
  #disposed = false;

  constructor({
    alarms = resolveAlarmsApi(),
    scheduler,
    now = Date.now,
    alarmMinDelayMs = DEFAULT_ALARM_MIN_DELAY_MS,
    shortDeadlineMaxMs,
    namespace = 'watchdog',
    listen = false,
    onError = defaultOnError,
    onUnknownAlarm = null,
  } = {}) {
    this.#alarms = alarms ?? null;
    this.#scheduler = normalizeScheduler(scheduler);

    if (typeof now !== 'function') {
      throw new WatchdogError('invalid_clock', 'now must be a function returning milliseconds');
    }
    this.#now = now;

    this.#alarmMinDelayMs = normalizeDelay(alarmMinDelayMs, 'alarmMinDelayMs');
    this.#shortDeadlineMaxMs =
      shortDeadlineMaxMs === undefined
        ? this.#alarmMinDelayMs
        : normalizeDelay(shortDeadlineMaxMs, 'shortDeadlineMaxMs');

    const rawNamespace =
      typeof namespace === 'string' && namespace.trim() !== '' ? namespace.trim() : 'watchdog';
    this.#namespace = rawNamespace.endsWith(':') ? rawNamespace : `${rawNamespace}:`;

    this.#onError = typeof onError === 'function' ? onError : defaultOnError;
    this.#onUnknownAlarm = typeof onUnknownAlarm === 'function' ? onUnknownAlarm : null;

    if (listen) this.attach();
  }

  /** Number of active named deadlines (short-only helpers excluded). */
  get size() {
    return this.#entries.size;
  }

  get disposed() {
    return this.#disposed;
  }

  /**
   * Arm a one-shot deadline.
   *
   * `onExpire` receives a frozen expiry payload. It is never called with a
   * completion result; the payload always carries `success: false`.
   *
   * Options: `signal` (AbortSignal), `alarm` / `timer` (`"auto"`, true, false).
   */
  arm(nameOrSpec, delayMs, onExpire, options = {}) {
    this.#assertUsable();
    const spec = normalizeDeadlineSpec(nameOrSpec, delayMs, onExpire, options);

    const hasAlarms = Boolean(this.#alarms && typeof this.#alarms.create === 'function');
    const hasTimer = Boolean(this.#scheduler);

    let useTimer;
    if (spec.timer === false) {
      useTimer = false;
    } else if (spec.timer === true) {
      if (!hasTimer) {
        throw new WatchdogError('scheduler_unavailable', 'timer requested but no scheduler is available');
      }
      useTimer = true;
    } else {
      useTimer = hasTimer && spec.delayMs < this.#shortDeadlineMaxMs;
    }

    let useAlarm;
    if (spec.alarm === false) {
      useAlarm = false;
    } else if (spec.alarm === true) {
      if (!hasAlarms) {
        throw new WatchdogError('alarm_unavailable', 'alarm requested but alarms API is unavailable');
      }
      useAlarm = true;
    } else {
      useAlarm = hasAlarms;
    }

    if (!useTimer && !useAlarm) {
      throw new WatchdogError(
        'no_backend',
        'no timer or alarm backend is available for this deadline',
      );
    }

    const previous = this.#entries.get(spec.name);
    if (previous) this.#cancelEntry(previous, 'replaced');

    const entry = {
      name: spec.name,
      delayMs: spec.delayMs,
      expiresAt: this.#now() + spec.delayMs,
      onExpire: spec.onExpire,
      signal: spec.signal,
      alarmName: `${this.#namespace}${spec.name}`,
      timerId: null,
      alarmArmed: false,
      abortListener: null,
      fired: false,
      cancelled: false,
      cancelReason: null,
    };
    this.#entries.set(entry.name, entry);

    if (spec.signal) {
      if (spec.signal.aborted) {
        this.#cancelEntry(entry, 'aborted');
        return this.#makeHandle(entry);
      }
      if (typeof spec.signal.addEventListener === 'function') {
        const onAbort = () => {
          this.#cancelEntry(entry, 'aborted');
        };
        try {
          spec.signal.addEventListener('abort', onAbort, { once: true });
          entry.abortListener = onAbort;
        } catch (cause) {
          this.#reportError(
            new WatchdogError('signal_listen_failed', 'could not observe the abort signal', { cause }),
          );
        }
      }
    }

    let timerError = null;
    if (useTimer) {
      try {
        this.#startTimer(entry);
      } catch (error) {
        timerError = error;
      }
    }

    let alarmError = null;
    if (useAlarm) {
      try {
        this.#armAlarm(entry);
      } catch (error) {
        alarmError = error;
      }
    }

    if (timerError && entry.alarmArmed === false) {
      this.#cancelEntry(entry, 'timer_failed');
      throw timerError;
    }
    if (alarmError && entry.timerId === null) {
      this.#cancelEntry(entry, 'alarm_failed');
      throw alarmError;
    }
    if (timerError) this.#reportError(timerError);
    if (alarmError) this.#reportError(alarmError);

    return this.#makeHandle(entry);
  }

  /** Alias for `arm`; kept because callers describe deadlines as scheduling. */
  scheduleDeadline(nameOrSpec, delayMs, onExpire, options = {}) {
    return this.arm(nameOrSpec, delayMs, onExpire, options);
  }

  /** Alias for `arm`; `arm` already replaces an existing deadline by name. */
  reset(nameOrSpec, delayMs, onExpire, options = {}) {
    return this.arm(nameOrSpec, delayMs, onExpire, options);
  }

  /**
   * Arm a bare one-shot short timer with no alarm backstop. Returns an
   * idempotent cancel function. The callback receives an expiry payload and is
   * never treated as a completion signal.
   */
  scheduleShort(name, ms, callback, options = {}) {
    this.#assertUsable();
    const shortName = normalizeName(name);
    const delay = normalizeDelay(ms, 'ms');
    if (delay > this.#shortDeadlineMaxMs) {
      throw new WatchdogError(
        'invalid_delay',
        `ms must be <= ${this.#shortDeadlineMaxMs} (the short-deadline window); ` +
          'use arm() for longer deadlines',
      );
    }
    if (delay > MAX_TIMER_DELAY_MS) {
      throw new WatchdogError('invalid_delay', `ms must be <= ${MAX_TIMER_DELAY_MS}`);
    }
    if (typeof callback !== 'function') {
      throw new WatchdogError('invalid_callback', 'callback must be a function');
    }
    if (!this.#scheduler) {
      throw new WatchdogError('scheduler_unavailable', 'no scheduler is available');
    }

    const signal = options.signal ?? null;
    if (signal?.aborted) return () => false;

    const previous = this.#shorts.get(shortName);
    if (previous) previous.cancel();

    let timerId = null;
    let cancelled = false;
    let abortListener = null;

    const cancel = () => {
      if (cancelled) return false;
      cancelled = true;
      if (timerId !== null) {
        try {
          this.#scheduler.clearTimeout(timerId);
        } catch (cause) {
          this.#reportError(
            new WatchdogError('scheduler_clear_failed', 'could not clear the short timer', { cause }),
          );
        }
        timerId = null;
      }
      if (abortListener && signal && typeof signal.removeEventListener === 'function') {
        try {
          signal.removeEventListener('abort', abortListener);
        } catch {
          // best effort
        }
      }
      abortListener = null;
      if (this.#shorts.get(shortName)?.cancel === cancel) this.#shorts.delete(shortName);
      return true;
    };

    try {
      timerId = this.#scheduler.setTimeout(() => {
        timerId = null;
        if (cancelled) return;
        cancelled = true;
        if (this.#shorts.get(shortName)?.cancel === cancel) this.#shorts.delete(shortName);
        if (abortListener && signal && typeof signal.removeEventListener === 'function') {
          try {
            signal.removeEventListener('abort', abortListener);
          } catch {
            // best effort
          }
        }
        abortListener = null;

        const info = Object.freeze({
          name: shortName,
          kind: 'short-deadline',
          status: 'expired',
          success: false,
          source: 'timer',
          delayMs: delay,
        });
        try {
          const result = callback(info);
          if (result && typeof result.then === 'function') {
            result.catch((error) => this.#reportError(error));
          }
        } catch (error) {
          this.#reportError(error);
        }
      }, delay);
    } catch (cause) {
      throw new WatchdogError('scheduler_failed', 'could not arm the short timer', { cause });
    }

    if (signal && typeof signal.addEventListener === 'function') {
      abortListener = () => {
        cancel();
      };
      try {
        signal.addEventListener('abort', abortListener, { once: true });
      } catch (cause) {
        abortListener = null;
        this.#reportError(
          new WatchdogError('signal_listen_failed', 'could not observe the abort signal', { cause }),
        );
      }
    }

    // A synchronous fake scheduler may already have fired the callback.
    if (!cancelled) this.#shorts.set(shortName, { cancel });
    return cancel;
  }

  /** Cancel one deadline by name. Returns whether it was active. */
  cancel(name) {
    const entry = this.#entries.get(normalizeName(name));
    return entry ? this.#cancelEntry(entry, 'cancelled') : false;
  }

  /** Cancel every deadline and short timer. Returns how many were cancelled. */
  cancelAll() {
    let count = 0;
    for (const entry of [...this.#entries.values()]) {
      if (this.#cancelEntry(entry, 'cancel_all')) count += 1;
    }
    for (const short of [...this.#shorts.values()]) {
      if (short.cancel()) count += 1;
    }
    return count;
  }

  has(name) {
    return this.#entries.has(normalizeName(name));
  }

  /** Snapshot of one deadline, or null. */
  get(name) {
    const entry = this.#entries.get(normalizeName(name));
    if (!entry) return null;
    return {
      name: entry.name,
      delayMs: entry.delayMs,
      expiresAt: entry.expiresAt,
      alarmName: entry.alarmName,
      hasTimer: entry.timerId !== null,
      alarmArmed: entry.alarmArmed,
    };
  }

  /** Snapshot of all deadlines, soonest first. */
  pending() {
    const now = this.#now();
    return [...this.#entries.values()]
      .sort((a, b) => a.expiresAt - b.expiresAt || a.name.localeCompare(b.name))
      .map((entry) => ({
        name: entry.name,
        delayMs: entry.delayMs,
        expiresAt: entry.expiresAt,
        remainingMs: Math.max(0, entry.expiresAt - now),
        alarmName: entry.alarmName,
        hasTimer: entry.timerId !== null,
        alarmArmed: entry.alarmArmed,
      }));
  }

  /**
   * Route an `alarms.onAlarm` event into the registry. Unknown names are
   * durable backstops from a previous worker life: the extension must
   * reconcile them against persisted job state, so they are reported through
   * `onUnknownAlarm` instead of being treated as completion.
   */
  handleAlarm(alarmLike) {
    const alarmName = typeof alarmLike === 'string' ? alarmLike : alarmLike?.name;
    if (typeof alarmName !== 'string' || !alarmName.startsWith(this.#namespace)) {
      return { handled: false, fired: false, reason: 'not_watchdog_alarm' };
    }

    const name = alarmName.slice(this.#namespace.length);
    const entry = this.#entries.get(name);
    if (!entry) {
      if (this.#onUnknownAlarm) {
        try {
          this.#onUnknownAlarm(name, alarmLike);
        } catch (error) {
          this.#reportError(error);
        }
      }
      return { handled: false, fired: false, reason: 'unknown_deadline', name };
    }

    entry.alarmArmed = false;
    // The alarm that fired no longer exists, so forget its schedule before any
    // re-arm decision.
    this.#alarmSchedule.delete(entry.alarmName);
    const now = this.#now();

    if (now < entry.expiresAt) {
      let rearmed = false;
      try {
        if (entry.timerId === null && this.#scheduler) this.#startTimer(entry);
        this.#armAlarm(entry);
        rearmed = true;
      } catch (error) {
        this.#reportError(error);
        if (entry.timerId === null) this.#cancelEntry(entry, 'rearm_failed');
      }
      return {
        handled: true,
        fired: false,
        rearmed,
        name,
        remainingMs: entry.expiresAt - now,
      };
    }

    const deadline = this.#fire(entry, 'alarm');
    return { handled: true, fired: Boolean(deadline), name, deadline };
  }

  /** Register `alarms.onAlarm` for this watchdog. Optional; handleAlarm works too. */
  attach() {
    this.#assertUsable();
    if (this.#attached) return this;
    const event = this.#alarms?.onAlarm;
    if (!event || typeof event.addListener !== 'function') return this;

    this.#alarmListener = (alarm) => {
      try {
        this.handleAlarm(alarm);
      } catch (error) {
        this.#reportError(error);
      }
    };
    event.addListener(this.#alarmListener);
    this.#attached = true;
    return this;
  }

  detach() {
    if (!this.#attached) return;
    try {
      this.#alarms?.onAlarm?.removeListener?.(this.#alarmListener);
    } catch (error) {
      this.#reportError(error);
    }
    this.#alarmListener = null;
    this.#attached = false;
  }

  /** Cancel everything, detach listeners, and refuse further arming. */
  dispose() {
    if (this.#disposed) return;
    this.cancelAll();
    this.detach();
    this.#disposed = true;
  }

  #assertUsable() {
    if (this.#disposed) {
      throw new WatchdogError('disposed', 'watchdog has been disposed');
    }
  }

  #makeHandle(entry) {
    const watchdog = this;
    return {
      name: entry.name,
      alarmName: entry.alarmName,
      get expiresAt() {
        return entry.expiresAt;
      },
      get active() {
        return !entry.fired && !entry.cancelled && watchdog.#entries.get(entry.name) === entry;
      },
      get fired() {
        return entry.fired;
      },
      get cancelled() {
        return entry.cancelled;
      },
      get cancelReason() {
        return entry.cancelReason;
      },
      cancel() {
        return watchdog.#cancelEntry(entry, 'cancelled');
      },
    };
  }

  #startTimer(entry) {
    if (!this.#scheduler) {
      throw new WatchdogError('scheduler_unavailable', 'no scheduler is available');
    }
    const remaining = Math.max(0, entry.expiresAt - this.#now());
    const delay = Math.min(remaining, MAX_TIMER_DELAY_MS);

    try {
      entry.timerId = this.#scheduler.setTimeout(() => {
        entry.timerId = null;
        try {
          this.#fire(entry, 'timer');
        } catch (error) {
          this.#reportError(error);
        }
      }, delay);
    } catch (cause) {
      entry.timerId = null;
      throw new WatchdogError('scheduler_failed', 'could not arm the deadline timer', { cause });
    }
  }

  #armAlarm(entry) {
    const alarms = this.#alarms;
    if (!alarms || typeof alarms.create !== 'function') {
      throw new WatchdogError('alarm_unavailable', 'alarms API is unavailable');
    }

    const now = this.#now();
    const remaining = Math.max(0, entry.expiresAt - now);
    // Alarms clamp anything sooner than the API minimum, so ask for the
    // earliest time the browser can actually honour. This is a backstop,
    // not the primary short-deadline path.
    const when = Math.ceil(now + Math.max(remaining, this.#alarmMinDelayMs));

    // Never reset an earlier one-shot cadence: an alarm already scheduled at
    // or before `when` is left in place instead of being replaced.
    const known = this.#alarmSchedule.get(entry.alarmName);
    if (known !== undefined && known <= when) {
      entry.alarmArmed = true;
      return;
    }

    // Consult the existing alarm before creating one. `get` runs even when a
    // callback-style API is in use; a promise result is reconciled below so a
    // surviving earlier alarm from a previous worker life keeps its time.
    this.#queryExistingAlarm(entry, when);

    try {
      const result = alarms.create(entry.alarmName, { when });
      entry.alarmArmed = true;
      this.#alarmSchedule.set(entry.alarmName, when);
      if (result && typeof result.then === 'function') {
        result.catch((cause) => {
          entry.alarmArmed = false;
          this.#alarmSchedule.delete(entry.alarmName);
          const error = new WatchdogError(
            'alarm_create_failed',
            `could not arm alarm ${entry.alarmName}`,
            { cause },
          );
          // Last-resort fallback: a long one-shot timer rather than a hung job.
          if (entry.timerId === null && this.#scheduler && !entry.fired && !entry.cancelled) {
            try {
              this.#startTimer(entry);
            } catch (fallbackError) {
              this.#reportError(fallbackError);
            }
          }
          this.#reportError(error);
        });
      }
    } catch (cause) {
      entry.alarmArmed = false;
      this.#alarmSchedule.delete(entry.alarmName);
      throw new WatchdogError('alarm_create_failed', `could not arm alarm ${entry.alarmName}`, {
        cause,
      });
    }
  }

  /**
   * Read the alarm already registered under this name (if any). If it is
   * scheduled earlier than the deadline we just asked for, put the earlier
   * time back so re-arming never postpones an existing one-shot cadence.
   */
  #queryExistingAlarm(entry, when) {
    const alarms = this.#alarms;
    if (!alarms || typeof alarms.get !== 'function') return;

    let settled = false;
    const inspect = (alarm) => {
      if (settled) return;
      settled = true;
      if (!alarm || typeof alarm.scheduledTime !== 'number') return;
      if (alarm.scheduledTime >= when) return;
      if (entry.fired || entry.cancelled || !entry.alarmArmed) return;
      if (this.#entries.get(entry.name) !== entry) return;

      const earlier = alarm.scheduledTime;
      this.#alarmSchedule.set(entry.alarmName, earlier);
      try {
        const result = alarms.create(entry.alarmName, { when: earlier });
        if (result && typeof result.then === 'function') {
          result.catch((cause) => {
            this.#reportError(
              new WatchdogError(
                'alarm_create_failed',
                `could not preserve the earlier alarm ${entry.alarmName}`,
                { cause },
              ),
            );
          });
        }
      } catch (cause) {
        this.#reportError(
          new WatchdogError(
            'alarm_create_failed',
            `could not preserve the earlier alarm ${entry.alarmName}`,
            { cause },
          ),
        );
      }
    };

    try {
      const result = alarms.get(entry.alarmName, inspect);
      if (result && typeof result.then === 'function') {
        result.then(inspect).catch((cause) => {
          settled = true;
          this.#reportError(
            new WatchdogError('alarm_get_failed', `could not read alarm ${entry.alarmName}`, {
              cause,
            }),
          );
        });
      }
    } catch (cause) {
      settled = true;
      this.#reportError(
        new WatchdogError('alarm_get_failed', `could not read alarm ${entry.alarmName}`, { cause }),
      );
    }
  }

  #clearAlarm(alarmName) {
    this.#alarmSchedule.delete(alarmName);
    const alarms = this.#alarms;
    if (!alarms || typeof alarms.clear !== 'function') return;
    try {
      // Callback form keeps old Chrome happy; Firefox and newer Chrome ignore
      // the extra argument and return a promise instead.
      const result = alarms.clear(alarmName, () => {});
      if (result && typeof result.then === 'function') {
        result.catch((cause) =>
          this.#reportError(
            new WatchdogError('alarm_clear_failed', `could not clear alarm ${alarmName}`, {
              cause,
            }),
          ),
        );
      }
    } catch (cause) {
      this.#reportError(
        new WatchdogError('alarm_clear_failed', `could not clear alarm ${alarmName}`, { cause }),
      );
    }
  }

  #cancelEntry(entry, reason = 'cancelled') {
    if (entry.fired || entry.cancelled) return false;
    entry.cancelled = true;
    entry.cancelReason = reason;
    if (this.#entries.get(entry.name) === entry) this.#entries.delete(entry.name);
    this.#cleanup(entry, { clearAlarm: true });
    return true;
  }

  #cleanup(entry, { clearAlarm = true } = {}) {
    if (entry.timerId !== null) {
      try {
        this.#scheduler?.clearTimeout(entry.timerId);
      } catch (cause) {
        this.#reportError(
          new WatchdogError('scheduler_clear_failed', 'could not clear the deadline timer', {
            cause,
          }),
        );
      }
      entry.timerId = null;
    }

    if (entry.abortListener && entry.signal && typeof entry.signal.removeEventListener === 'function') {
      try {
        entry.signal.removeEventListener('abort', entry.abortListener);
      } catch {
        // best effort
      }
    }
    entry.abortListener = null;

    if (clearAlarm && entry.alarmArmed) {
      entry.alarmArmed = false;
      this.#clearAlarm(entry.alarmName);
    } else if (!clearAlarm) {
      entry.alarmArmed = false;
    }
  }

  #fire(entry, source) {
    if (entry.fired || entry.cancelled || this.#entries.get(entry.name) !== entry) return null;

    const now = this.#now();
    if (now < entry.expiresAt) {
      // Early fire (clock skew or the 32-bit timer cap): re-arm one-shot.
      try {
        if (entry.timerId === null && this.#scheduler) this.#startTimer(entry);
        if (source === 'alarm') this.#armAlarm(entry);
      } catch (error) {
        this.#reportError(error);
        if (entry.timerId === null && !entry.alarmArmed) {
          this.#cancelEntry(entry, 'rearm_failed');
        }
      }
      return null;
    }

    entry.fired = true;
    this.#entries.delete(entry.name);
    this.#cleanup(entry, { clearAlarm: source !== 'alarm' });

    const deadline = Object.freeze({
      name: entry.name,
      kind: 'deadline',
      status: 'expired',
      success: false,
      source,
      expiresAt: entry.expiresAt,
      delayMs: entry.delayMs,
      overdueMs: Math.max(0, now - entry.expiresAt),
    });

    try {
      const result = entry.onExpire(deadline);
      if (result && typeof result.then === 'function') {
        result.catch((error) => this.#reportError(error));
      }
    } catch (error) {
      this.#reportError(error);
    }

    return deadline;
  }

  #reportError(error) {
    try {
      const result = this.#onError(error);
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch {
      // Reporting must never break the watchdog.
    }
  }
}

/** Factory matching the extension's plain-module style. */
export function createWatchdog(options = {}) {
  return new Watchdog(options);
}
