/**
 * jobs.js - pure durable job reducer and turn state machine for gemini-advice.
 *
 * Zero dependencies. No DOM, no `chrome.*`/`browser.*`, no I/O, no timers, no
 * `Date.now()`: time is always supplied by the caller (`now`, `event.at`,
 * `createdAt`), so the module is deterministic and unit-testable in Node and in
 * the MV3 service worker.
 *
 * Usage
 * -----
 *   import {
 *     createInitialJob, reduceJob, createTurnState, reduceTurn,
 *     isTerminal, isResumable, deadlineFor, evaluateCompletion,
 *   } from './jobs.js';
 *
 *   // Durable job (service worker, single writer):
 *   let job = createInitialJob({
 *     id: 'gj_1', promptHash: 'sha256:...', prompt: 'hi',
 *     method: 'ask', mode: 'auto', createdAt: 1000,
 *   });
 *   let { job: next, effects } = reduceJob(job, { type: 'enqueue', eventId: 'e1' }, 1000);
 *   ({ job: next, effects } = reduceJob(next, {
 *     type: 'submit_intent', eventId: 'e2', tabId: 7,
 *   }, 1100));
 *   // effects === [
 *   //   { type: 'persist_submit_intent', intent: {...} },   <- write-ahead
 *   //   { type: 'click_send', attempt: 1, tabId: 7 },        <- exactly once
 *   //   { type: 'arm_watchdog', kind: 'sendAcceptance', at: ..., budgetMs: 15000 },
 *   // ]
 *
 *   // Per-tab turn FSM (content script):
 *   let turn = createTurnState({ conversationId: 'gc_1', baseline: { userTurns: 2, assistantTurns: 2 } });
 *   ({ turn, effects } = reduceTurn(turn, { type: 'submit_intent' }, 500));
 *
 * Both reducers always return `{ job, effects }` / `{ turn, effects }`, never a
 * bare state. `effects` is a pure JSON-serializable list for the caller (store,
 * watchdog, tab driver, content script) to execute; this module performs no
 * side effects. Reducers never mutate their input: an ignored event returns
 * the original state object, an applied event returns a fresh deep copy.
 *
 * Event shape
 * -----------
 *   { type, eventId?, requestId?, seq?, epoch?, lease?, ...payload }
 *
 * Events are deduplicated by `eventId`, else by `(requestId, seq)`. Duplicate
 * events are complete no-ops (no effects). An event whose `seq` is not greater
 * than the last applied seq for the same request is stale and rejected
 * (`stale_seq`) instead of regressing state; operator/control events (cancel,
 * approve, park, resume, retry, deadline, fencing, ack, reconnect) are exempt.
 * Events rejected by fencing or by a missing prerequisite are consumed too:
 * resend with a new event id after fixing the ordering.
 *
 * Guarantees (at-most-once submit, never resend)
 * ---------------------------------------------
 * - `submit_intent` persists SUBMIT_INTENT and only then emits `click_send`,
 *   in that order. A second `submit_intent` for the same attempt is rejected
 *   (`submit_intent_already_persisted`) and a second `click_sent` is rejected
 *   (`click_already_sent`): at most one submit click per attempt.
 * - `accepted` requires positive evidence (`positive: true` or evidence with
 *   `newUserTurn`/`newModelResponse`/`stopControl`/`taskStarted`) and must not
 *   match the pre-submit baseline. Acceptance is never inferred.
 * - Timeout after a click without acceptance, transport loss, or an unknown
 *   outcome becomes `ambiguous` (never a resend). `ambiguous` has its own
 *   deadline and then becomes `timed_out`; only an explicit `retry` increments
 *   the attempt (capped at `maxAttempts`), and after a click a retry requires
 *   `regenerate: true`. Reconnect/resume never emit `click_send`.
 * - Reconnect with the job id in the inflight list emits `resume_inflight`.
 *   Reconnect without it fails the job with `extension_state_lost` (never
 *   replayed). Parked jobs reconcile instead.
 *
 * Termination guarantees (no infinite wait)
 * -----------------------------------------
 * Every non-terminal, non-parked state has a deadline (see `deadlineFor` and
 * `DEFAULT_BUDGETS`; defaults are tight for chat: 120 s streaming stall, 180 s
 * ask ceiling, 15 s send acceptance; tasks and Deep Research get 30 min
 * ceilings; all overridable via `budgets`). Deadlines are absolute: progress
 * events refresh the stall window but never slide past the work anchor
 * (`submittedAt`/`acceptedAt`/resume), `queueHard` for queued work, or
 * `ambiguousAt`/`attentionAt` for waits. Every event that keeps a machine alive
 * emits `arm_watchdog` (or `disarm_watchdog` when it terminates/parks); duplicate
 * and terminal events are no-ops or acks.
 * When the caller feeds `{ type: 'deadline' }` at/after that deadline:
 *   - queued / needs_tab / submitting before click -> `timed_out` (terminal)
 *   - submitting after click, no acceptance        -> `ambiguous`
 *   - ambiguous                                    -> `timed_out`
 *   - accepted / thinking / streaming / settling    -> `partial` when an answer
 *                                                     was extracted, else
 *                                                     `timed_out` (terminal)
 *   - needs_user approval on task/Deep Research     -> `parked` (resumable)
 *   - needs_user otherwise                         -> `timed_out` (terminal)
 * `transport_lost` marks a reconnect deadline; `reconnect` without the id, or a
 * reconnect deadline, always ends in a terminal state or `ambiguous`. Cancel
 * and park are explicit escapes; parked is deliberately resumable (no deadline).
 * Unknown event types are rejected with the current deadline in the effect.
 *
 * Result lifecycle
 * ----------------
 * Terminal states (`completed`, `partial`, `cancelled`, `timed_out`, `failed`)
 * are immutable: late results are acked (`ack_late_result`) and never applied;
 * duplicate terminal events with the same event id are complete no-ops; repeat
 * acks are idempotent (`drop_result`). Cancel is monotonic and wins over late
 * results. Epoch/lease fencing rejects stale or future events before they can
 * touch state.
 *
 * Surfaces
 * --------
 * Jobs carry `surface: "chat" | "task"` (default `chat`). The task surface
 * models slower server-side work (VM tools, artifacts, approvals) through
 * `task_started`, `task_running`, `task_needs_approval`, `task_detached`,
 * `task_progress`, `task_artifact`, `task_complete`, `task_failed`, plus
 * `park`/`resume_parked`. Tasks never auto-approve: `auto_start` is recorded
 * and rejected for tasks, and only an explicit `approve` moves them forward.
 * Task completion requires positive evidence (report/artifact). Task timeouts
 * produce `partial`/`timed_out` with a handle, or park on approval timeout,
 * never an indefinite wait.
 *
 * Deep Research follows the same shape: `deep_research_plan` ->
 * `needs_approval` (unless auto-start), `approve`, `auto_start` (observed and
 * flagged when not approved), `park` (parked/detached), `resume_parked`, and
 * `complete` when the server-side run finishes. `approve` on a parked job is
 * rejected (`parked_requires_resume`): resume it first.
 */

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const JOB_STATES = Object.freeze([
  'queued',
  'needs_tab',
  'submitting',
  'accepted',
  'thinking',
  'streaming',
  'settling',
  'needs_user',
  'ambiguous',
  'parked',
  'completed',
  'partial',
  'cancelled',
  'timed_out',
  'failed',
]);

export const TURN_STATES = Object.freeze(['idle', ...JOB_STATES.filter((s) => s !== 'queued' && s !== 'needs_tab')]);

/** States after which no further result may change the job. */
export const TERMINAL_STATES = Object.freeze(['completed', 'partial', 'cancelled', 'timed_out', 'failed']);

/** States that may be resumed later (parked) or reconciled (attention). */
export const RESUMABLE_STATES = Object.freeze(['idle', 'queued', 'needs_tab', 'needs_user', 'ambiguous', 'parked']);

/** Result-bearing events that must be acked, not applied, after termination. */
const RESULT_EVENTS = Object.freeze(
  new Set([
    'accepted',
    'thinking',
    'streaming',
    'extract',
    'settling',
    'completed',
    'partial',
    'needs_user',
    'ambiguous',
    'fail',
    'timed_out',
    'task_started',
    'task_running',
    'task_needs_approval',
    'task_detached',
    'task_progress',
    'task_artifact',
    'task_complete',
    'task_failed',
  ]),
);

/** Stage ordering used to ignore out-of-order progress instead of regressing. */
const STAGE_RANK = Object.freeze({ accepted: 1, thinking: 2, streaming: 3, settling: 4 });

/**
 * Default budgets in milliseconds. Overridable per job/turn via `budgets`.
 * Values follow the plan: input 30 s, acceptance 15 s, queue 5 min (20 min hard),
 * thinking stall 5 min (10 min deep think, 60 min ceiling), streaming stall
 * 120 s, settling 10 s, needs-user 10 min. Chat asks additionally cap at 180 s
 * by default; task work gets a 30 min ceiling. Parked has no deadline.
 */
export const DEFAULT_BUDGETS = Object.freeze({
  input: 30_000,
  queue: 300_000,
  queueHard: 1_200_000,
  sendAcceptance: 15_000,
  thinkingStall: 300_000,
  deepThinkStall: 600_000,
  streamingStall: 120_000,
  settle: 10_000,
  needsUser: 600_000,
  taskApproval: 900_000,
  ambiguous: 120_000,
  reconnect: 60_000,
  chatCeiling: 180_000,
  taskCeiling: 1_800_000,
  ceilingHard: 3_600_000,
});

/**
 * State graph. A transition is only applied when the target is listed for the
 * current state (same-state transitions are always allowed). Terminal states
 * have no outgoing transitions.
 */
const SHARED_TRANSITIONS = Object.freeze({
  submitting: [
    'queued',
    'idle',
    'accepted',
    'ambiguous',
    'needs_user',
    'parked',
    'completed',
    'partial',
    'cancelled',
    'timed_out',
    'failed',
  ],
  accepted: [
    'thinking',
    'streaming',
    'settling',
    'needs_user',
    'ambiguous',
    'parked',
    'completed',
    'partial',
    'cancelled',
    'timed_out',
    'failed',
  ],
  thinking: [
    'streaming',
    'settling',
    'needs_user',
    'ambiguous',
    'parked',
    'completed',
    'partial',
    'cancelled',
    'timed_out',
    'failed',
  ],
  streaming: [
    'settling',
    'needs_user',
    'ambiguous',
    'parked',
    'completed',
    'partial',
    'cancelled',
    'timed_out',
    'failed',
  ],
  settling: [
    'streaming',
    'needs_user',
    'ambiguous',
    'parked',
    'completed',
    'partial',
    'cancelled',
    'timed_out',
    'failed',
  ],
  needs_user: [
    'queued',
    'idle',
    'submitting',
    'accepted',
    'thinking',
    'streaming',
    'settling',
    'ambiguous',
    'parked',
    'completed',
    'partial',
    'cancelled',
    'timed_out',
    'failed',
  ],
  ambiguous: [
    'queued',
    'idle',
    'submitting',
    'accepted',
    'thinking',
    'streaming',
    'settling',
    'needs_user',
    'parked',
    'completed',
    'partial',
    'cancelled',
    'timed_out',
    'failed',
  ],
  parked: [
    'queued',
    'idle',
    'accepted',
    'thinking',
    'streaming',
    'settling',
    'needs_user',
    'ambiguous',
    'completed',
    'partial',
    'cancelled',
    'timed_out',
    'failed',
  ],
  completed: [],
  partial: [],
  cancelled: [],
  timed_out: [],
  failed: [],
});

export const JOB_TRANSITIONS = freezeTable({
  queued: ['needs_tab', 'submitting', 'accepted', 'parked', 'needs_user', 'cancelled', 'timed_out', 'failed'],
  needs_tab: ['queued', 'submitting', 'accepted', 'parked', 'needs_user', 'cancelled', 'timed_out', 'failed'],
  ...SHARED_TRANSITIONS,
});

export const TURN_TRANSITIONS = freezeTable({
  idle: ['submitting', 'accepted', 'needs_user', 'parked', 'cancelled', 'timed_out', 'failed'],
  ...SHARED_TRANSITIONS,
});

/* -------------------------------------------------------------------------- */
/* Public predicates                                                          */
/* -------------------------------------------------------------------------- */

/** True when a state name or machine object is terminal. */
export function isTerminal(value) {
  const state = typeof value === 'string' ? value : value && value.state;
  return TERMINAL_STATES.includes(state);
}

/** True when a state name or machine object may be resumed/reconciled later. */
export function isResumable(value) {
  const state = typeof value === 'string' ? value : value && value.state;
  return RESUMABLE_STATES.includes(state);
}

/**
 * The next deadline for a machine, or null when terminal/parked.
 * Returns `{ kind, at, budgetMs }`; `at` is absolute (lastActivityAt + budget).
 *
 * Every stall budget is additionally clamped by an absolute anchor so that
 * progress events (`streaming`, `extract`, repeated `ambiguous`, task
 * progress) can refresh `lastActivityAt` but can never slide the deadline
 * forever: a chat job stops after `chatCeiling` from its work anchor, a task
 * or Deep Research job after `taskCeiling`, a queued job after `queueHard`,
 * and attention/ambiguity waits are anchored on when they started.
 */
export function deadlineFor(machine, now = 0) {
  if (!machine || isTerminal(machine.state) || machine.state === 'parked') return null;
  const budgets = { ...DEFAULT_BUDGETS, ...(machine.budgets || {}) };
  const anchor = machine.lastActivityAt ?? machine.createdAt ?? now;
  const slowSurface =
    machine.surface === 'task' ||
    !!(machine.task && machine.task.active) ||
    !!(machine.deepResearch && machine.deepResearch.active);
  const workCeiling = slowSurface ? budgets.taskCeiling : budgets.chatCeiling;
  const workAnchor =
    machine.workAnchorAt ?? machine.submittedAt ?? machine.acceptedAt ?? machine.createdAt ?? anchor;
  let kind = 'ceiling';
  let base = budgets.chatCeiling;
  let hardAnchor = null;
  let hardLimit = Infinity;
  switch (machine.state) {
    case 'queued':
      kind = 'queue';
      base = budgets.queue;
      hardAnchor = machine.enqueuedAt ?? machine.createdAt ?? anchor;
      hardLimit = budgets.queueHard;
      break;
    case 'needs_tab':
      kind = 'input';
      base = budgets.input;
      hardAnchor = machine.enqueuedAt ?? machine.createdAt ?? anchor;
      hardLimit = budgets.queueHard;
      break;
    case 'submitting':
      kind = machine.submitIntent ? 'sendAcceptance' : 'input';
      base = kind === 'sendAcceptance' ? budgets.sendAcceptance : budgets.input;
      if (machine.submitIntent) {
        hardAnchor = workAnchor;
        hardLimit = workCeiling;
      }
      break;
    case 'accepted':
    case 'thinking':
      kind = 'thinking';
      base = budgets.thinkingStall;
      hardAnchor = workAnchor;
      hardLimit = workCeiling;
      break;
    case 'streaming':
      kind = 'streaming';
      base = budgets.streamingStall;
      hardAnchor = workAnchor;
      hardLimit = workCeiling;
      break;
    case 'settling':
      kind = 'settle';
      base = budgets.settle;
      hardAnchor = workAnchor;
      hardLimit = workCeiling;
      break;
    case 'needs_user':
      kind =
        machine.task && (machine.task.active || machine.task.phase !== 'idle')
          ? 'taskApproval'
          : machine.deepResearch && machine.deepResearch.active
            ? 'taskApproval'
            : 'needsUser';
      base = kind === 'taskApproval' ? budgets.taskApproval : budgets.needsUser;
      hardAnchor = machine.attentionAt ?? anchor;
      hardLimit = base;
      break;
    case 'ambiguous':
      kind = 'ambiguous';
      base = budgets.ambiguous;
      hardAnchor = machine.ambiguousAt ?? anchor;
      hardLimit = base;
      break;
    default:
      kind = 'ceiling';
      base = workCeiling;
      hardAnchor = workAnchor;
      hardLimit = workCeiling;
      break;
  }
  let budgetMs = base;
  if (hardAnchor != null) budgetMs = Math.min(budgetMs, hardAnchor + hardLimit - anchor);
  if (machine.pendingReconnect) {
    kind = 'reconnect';
    budgetMs = Math.min(budgetMs, budgets.reconnect);
  }
  budgetMs = Math.max(1, Math.min(budgetMs, budgets.ceilingHard));
  return { kind, at: anchor + budgetMs, budgetMs };
}

/**
 * Pure evaluation of the completion predicate (C1-C9 from the plan).
 * Every check must be explicitly true; a stopped/partial marker always wins
 * over a footer that still says complete.
 */
export const COMPLETION_CHECKS = Object.freeze([
  'newAssistantTurn',
  'generationSeen',
  'stopAbsent',
  'noProgressIndicator',
  'answerNonEmpty',
  'finishMarker',
  'noLatchedError',
  'fingerprintStable',
  'visibleOrStreamFinal',
]);

export function evaluateCompletion(evidence = {}) {
  const checks = {};
  const missing = [];
  for (const key of COMPLETION_CHECKS) {
    const ok = evidence[key] === true;
    checks[key] = ok;
    if (!ok) missing.push(key);
  }
  const stopped = evidence.stopped === true || evidence.partial === true;
  return { ok: missing.length === 0 && !stopped, missing, stopped, checks };
}

/* -------------------------------------------------------------------------- */
/* Factories                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Create a durable job.
 * @param {object} input
 * @param {string} input.id
 * @param {string} [input.promptHash]
 * @param {string} [input.prompt]
 * @param {string} [input.conversationId]
 * @param {'ask'|'reply'} [input.method]
 * @param {string} [input.mode]
 * @param {number} [input.createdAt]
 * @param {number} [input.maxAttempts=2]
 * @param {'chat'|'task'} [input.surface='chat']
 * @param {object} [input.budgets] per-job budget overrides
 */
export function createInitialJob(input = {}) {
  if (!input || typeof input.id !== 'string' || input.id.length === 0) {
    throw new TypeError('createInitialJob requires a non-empty string id');
  }
  return baseMachine(input, 'job');
}

/** Create a per-tab turn FSM state (same event vocabulary as a job). */
export function createTurnState(input = {}) {
  return baseMachine({ id: input.id ?? input.requestId ?? null, ...input }, 'turn');
}

/* -------------------------------------------------------------------------- */
/* Reducers                                                                   */
/* -------------------------------------------------------------------------- */

/** Reduce one event into a durable job. Returns `{ job, effects }`. */
export function reduceJob(state, event, now = 0) {
  return reduceMachine(state, event, now, 'job');
}

/** Reduce one event into a turn FSM. Returns `{ turn, effects }`. */
export function reduceTurn(state, event, now = 0) {
  return reduceMachine(state, event, now, 'turn');
}

function reduceMachine(state, event, now, kind) {
  if (!state || typeof state !== 'object') throw new TypeError(`${kind} state must be an object`);
  const at = resolveNow(state, event, now);
  const ev = normalizeEvent(event);
  if (!ev) return wrap(kind, state, [{ type: 'reject', reason: 'invalid_event' }, armDeadline(state, at)]);

  const key = eventKey(ev);
  if (key && state.seen && state.seen[key]) return wrap(kind, state, []);

  const fence = fenceCheck(state, ev, at);
  if (fence) {
    const deadline = deadlineFor(state, at);
    return wrap(kind, state, [
      {
        type: 'reject',
        reason: fence,
        epoch: state.epoch ?? 0,
        eventEpoch: ev.epoch ?? null,
        deadline: deadline ? { kind: deadline.kind, at: deadline.at } : null,
      },
      armDeadline(state, at),
    ]);
  }

  if (isTerminal(state.state)) {
    return wrap(kind, state, terminalEffects(state, ev));
  }

  // A seq that is not greater than the last applied seq for the same request
  // is stale (replayed after reconnect/duplicate content message): ignore it
  // instead of regressing state. eventId dedupe above still wins for exact
  // duplicates, and operator/control events are exempt so cancel/approve can
  // never be dropped by sequence bookkeeping.
  if (isStaleSeq(state, ev)) {
    return wrap(kind, state, [
      {
        type: 'reject',
        reason: 'stale_seq',
        requestId: ev.requestId,
        seq: ev.seq,
        lastSeq: state.lastSeq?.[ev.requestId] ?? null,
      },
      armDeadline(state, at),
    ]);
  }

  const next = clone(state);
  next.updatedAt = at;
  const effects = [];
  applyEvent(next, ev, at, effects, kind);

  if (key) {
    next.seen = next.seen || {};
    next.seen[key] = true;
  }
  if (ev.requestId != null && ev.seq != null) {
    next.lastSeq = next.lastSeq || {};
    const previous = next.lastSeq[ev.requestId];
    if (previous == null || ev.seq > previous) next.lastSeq[ev.requestId] = ev.seq;
  }
  next.lastEvent = { type: ev.type, at };

  const hasWatchdog = effects.some((e) => e.type === 'arm_watchdog' || e.type === 'disarm_watchdog');
  if (!hasWatchdog && !isTerminal(next.state) && next.state !== 'parked') {
    effects.push(armDeadline(next, at));
  }
  return wrap(kind, next, effects);
}

/* -------------------------------------------------------------------------- */
/* Event application                                                          */
/* -------------------------------------------------------------------------- */

function applyEvent(machine, ev, at, effects, kind) {
  switch (ev.type) {
    case 'enqueue': {
      if (transition(machine, ev, restState(kind), effects, kind, at)) {
        machine.enqueuedAt = at;
        machine.lastActivityAt = at;
        effects.push({ type: 'persist_job' });
      }
      break;
    }

    case 'tab_ready': {
      machine.tabId = ev.tabId ?? machine.tabId;
      machine.lastActivityAt = at;
      effects.push({ type: 'persist_job' });
      break;
    }

    case 'submit_intent': {
      const intent = machine.submitIntent;
      if (intent && intent.attempt === machine.attempt) {
        effects.push({ type: 'reject', reason: 'submit_intent_already_persisted', attempt: machine.attempt });
        break;
      }
      if (ev.promptHash != null && machine.promptHash != null && ev.promptHash !== machine.promptHash) {
        effects.push({ type: 'reject', reason: 'prompt_hash_mismatch' });
        break;
      }
      if (!transition(machine, ev, 'submitting', effects, kind, at)) break;
      const baseline = ev.baseline ?? machine.baseline ?? null;
      const nextIntent = {
        attempt: machine.attempt,
        promptHash: machine.promptHash,
        at,
        tabId: ev.tabId ?? machine.tabId ?? null,
        baseline,
        clicks: 0,
        clickedAt: null,
      };
      machine.submitIntent = nextIntent;
      if (baseline != null) machine.baseline = baseline;
      machine.submittedAt = at;
      machine.lastActivityAt = at;
      // Write-ahead: the intent must be persisted before the click effect.
      effects.push({ type: 'persist_submit_intent', intent: clone(nextIntent) });
      effects.push({ type: 'click_send', attempt: machine.attempt, tabId: nextIntent.tabId });
      break;
    }

    case 'click_sent': {
      const intent = machine.submitIntent;
      if (!intent || intent.attempt !== machine.attempt) {
        effects.push({ type: 'reject', reason: 'click_without_submit_intent' });
        break;
      }
      if (intent.clicks >= 1) {
        effects.push({ type: 'reject', reason: 'click_already_sent', attempt: machine.attempt });
        break;
      }
      intent.clicks += 1;
      intent.clickedAt = at;
      machine.clickCount = (machine.clickCount ?? 0) + 1;
      machine.lastActivityAt = at;
      effects.push({ type: 'persist_job' });
      break;
    }

    case 'accepted': {
      if (machine.acceptedAt != null) {
        machine.lastActivityAt = at;
        effects.push({ type: 'note_duplicate_acceptance' });
        break;
      }
      if (!machine.submitIntent) {
        effects.push({ type: 'reject', reason: 'accept_without_submit_intent' });
        break;
      }
      const evidence = ev.evidence ?? (ev.positive === true ? { positive: true } : null);
      const positive =
        ev.positive === true ||
        (evidence &&
          (evidence.newUserTurn === true ||
            evidence.newModelResponse === true ||
            evidence.stopControl === true ||
            evidence.taskStarted === true));
      if (!positive) {
        effects.push({ type: 'reject', reason: 'no_positive_evidence' });
        break;
      }
      const scoped = checkBaselineEvidence(machine.submitIntent.baseline ?? machine.baseline, evidence);
      if (!scoped.ok) {
        effects.push({ type: 'reject', reason: scoped.reason });
        break;
      }
      if (!transition(machine, ev, 'accepted', effects, kind, at)) break;
      machine.acceptedAt = at;
      machine.acceptanceEvidence = clone(evidence);
      machine.resumeState = null;
      machine.lastActivityAt = at;
      effects.push({ type: 'persist_job' });
      break;
    }

    case 'thinking':
    case 'streaming':
    case 'settling': {
      if (machine.acceptedAt == null && stageRank(machine.state) === 0) {
        effects.push({ type: 'reject', reason: `${ev.type}_before_acceptance` });
        break;
      }
      advanceStage(machine, ev, ev.type, at, effects, kind);
      break;
    }

    case 'extract': {
      const extraction = {
        answer: ev.answer ?? '',
        answerChars: ev.answerChars ?? (ev.answer ?? '').length,
        citations: clone(ev.citations ?? []),
        media: clone(ev.media ?? []),
        fingerprint: ev.fingerprint ?? null,
        turnId: ev.turnId ?? null,
        complete: ev.complete === true,
        at,
      };
      machine.extraction = extraction;
      machine.lastActivityAt = at;
      effects.push({ type: 'persist_extract', extraction: clone(extraction) });
      if (machine.mediaPending && (ev.mediaResolved === true || ev.mediaPending === false)) {
        machine.mediaPending = false;
        if (machine.deferredComplete) {
          const deferred = machine.deferredComplete;
          machine.deferredComplete = null;
          applyCompletion(machine, deferred.event, at, effects, kind);
        }
      }
      break;
    }

    case 'media_pending': {
      const pending = ev.pending !== false;
      if (pending) {
        machine.mediaPending = true;
        effects.push({ type: 'hold_settlement', reason: 'media_pending' });
      } else {
        machine.mediaPending = false;
        if (machine.deferredComplete) {
          const deferred = machine.deferredComplete;
          machine.deferredComplete = null;
          applyCompletion(machine, deferred.event, at, effects, kind);
        }
      }
      break;
    }

    case 'completed': {
      applyCompletion(machine, ev, at, effects, kind);
      break;
    }

    case 'partial': {
      applyPartial(machine, ev, at, effects, kind);
      break;
    }

    case 'needs_user': {
      if (machine.cancelRequested) {
        effects.push({ type: 'ack_late_result', resultId: ev.resultId ?? null });
        break;
      }
      if (machine.state !== 'needs_user' && machine.state !== 'parked') {
        machine.resumeState = machine.state;
      }
      if (!transition(machine, ev, 'needs_user', effects, kind, at)) break;
      machine.attentionReason = ev.reason ?? 'needs_user';
      machine.lastActivityAt = at;
      effects.push({ type: 'persist_job' });
      effects.push({ type: 'notify_needs_user', reason: machine.attentionReason, conversationId: machine.conversationId });
      break;
    }

    case 'ambiguous': {
      applyAmbiguous(machine, ev, at, effects, kind);
      break;
    }

    case 'cancel': {
      applyCancel(machine, ev, at, effects, kind);
      break;
    }

    case 'timed_out': {
      applyTimeoutEvent(machine, ev, at, effects, kind);
      break;
    }

    case 'fail': {
      applyFailure(machine, ev, at, effects, kind);
      break;
    }

    case 'retry': {
      applyRetry(machine, ev, at, effects, kind);
      break;
    }

    case 'ack': {
      applyAck(machine, ev, effects);
      break;
    }

    case 'reconnect': {
      applyReconnect(machine, ev, at, effects, kind);
      break;
    }

    case 'resume': {
      applyResume(machine, ev, at, effects, kind);
      break;
    }

    case 'epoch_fence': {
      applyEpochFence(machine, ev, at, effects, kind);
      break;
    }

    case 'lease': {
      applyLease(machine, ev, at, effects);
      break;
    }

    case 'deadline': {
      applyDeadlineEvent(machine, ev, at, effects, kind);
      break;
    }

    case 'transport_lost': {
      machine.pendingReconnect = true;
      if (machine.submitIntent != null && machine.acceptedAt == null) {
        applyAmbiguous(machine, { ...ev, reason: 'transport_lost', code: 'transport_lost' }, at, effects, kind);
      } else {
        effects.push({ type: 'reconnect_required', jobId: machine.id, conversationId: machine.conversationId });
      }
      break;
    }

    case 'deep_research_plan': {
      applyDeepResearchPlan(machine, ev, at, effects, kind);
      break;
    }

    case 'approve': {
      applyApprove(machine, ev, at, effects, kind);
      break;
    }

    case 'auto_start': {
      applyAutoStart(machine, ev, at, effects, kind);
      break;
    }

    case 'park': {
      applyPark(machine, ev, at, effects, kind);
      break;
    }

    case 'resume_parked': {
      applyResumeParked(machine, ev, at, effects, kind);
      break;
    }

    case 'task_started':
    case 'task_running':
    case 'task_needs_approval':
    case 'task_detached':
    case 'task_progress':
    case 'task_artifact':
    case 'task_complete':
    case 'task_failed': {
      applyTaskEvent(machine, ev, at, effects, kind);
      break;
    }

    default: {
      const deadline = deadlineFor(machine, at);
      effects.push({
        type: 'reject',
        reason: 'unhandled_event',
        eventType: ev.type,
        deadline: deadline ? { kind: deadline.kind, at: deadline.at } : null,
      });
      break;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Event handlers                                                             */
/* -------------------------------------------------------------------------- */

function applyCompletion(machine, ev, at, effects, kind) {
  if (machine.cancelRequested) {
    effects.push({ type: 'ack_late_result', resultId: ev.resultId ?? null });
    return;
  }
  if (ev.stopped === true || ev.partial === true) {
    applyPartial(machine, { ...ev, reason: ev.reason ?? 'stopped' }, at, effects, kind);
    return;
  }
  const accepted = machine.acceptedAt != null || stageRank(machine.state) > 0;
  if (!accepted && ev.reconciled !== true) {
    effects.push({ type: 'reject', reason: 'completion_before_acceptance' });
    effects.push({ type: 'reconcile_submit', attempt: machine.attempt });
    return;
  }

  const predicate = ev.predicate ? evaluateCompletion(ev.predicate) : null;
  if (predicate && predicate.stopped) {
    applyPartial(machine, { ...ev, reason: ev.reason ?? 'stopped' }, at, effects, kind);
    return;
  }
  if (predicate && !predicate.ok) {
    effects.push({ type: 'completion_rejected', missing: predicate.missing, checks: predicate.checks });
    return;
  }

  const baseline = (machine.submitIntent && machine.submitIntent.baseline) ?? machine.baseline ?? null;
  const scoped = checkBaselineEvidence(baseline, {
    turnId: ev.turnId,
    assistantTurns: ev.assistantTurns,
    matchesBaseline: ev.matchesBaseline,
  });
  if (!scoped.ok) {
    effects.push({ type: 'reject', reason: scoped.reason });
    return;
  }

  if (machine.mediaPending && ev.mediaResolved !== true) {
    machine.deferredComplete = { event: clone(ev) };
    effects.push({ type: 'hold_settlement', reason: 'media_pending' });
    return;
  }

  if (ev.resultId && machine.appliedResults[ev.resultId]) {
    effects.push({ type: 'ack_result', resultId: ev.resultId });
    return;
  }

  if (!transition(machine, ev, 'completed', effects, kind, at)) return;
  machine.completedAt = at;
  machine.terminalAt = at;
  if (machine.deepResearch && machine.deepResearch.active) machine.deepResearch.phase = 'complete';
  if (machine.task && machine.task.active) machine.task.phase = 'complete';
  machine.resultId = ev.resultId ?? defaultResultId(machine, 'completed');
  if (ev.resultId) machine.appliedResults[ev.resultId] = true;
  machine.result = buildResult(machine, 'completed', ev, at);
  effects.push({ type: 'persist_result', result: clone(machine.result) });
  effects.push({ type: 'notify_bridge', resultId: machine.resultId });
  effects.push({ type: 'disarm_watchdog' });
}

function applyPartial(machine, ev, at, effects, kind) {
  if (machine.cancelRequested) {
    effects.push({ type: 'ack_late_result', resultId: ev.resultId ?? null });
    return;
  }
  if (ev.resultId && machine.appliedResults[ev.resultId]) {
    effects.push({ type: 'ack_result', resultId: ev.resultId });
    return;
  }
  if (!transition(machine, ev, 'partial', effects, kind, at)) return;
  machine.terminalAt = at;
  machine.resultId = ev.resultId ?? defaultResultId(machine, 'partial');
  if (ev.resultId) machine.appliedResults[ev.resultId] = true;
  flag(machine, ev.reason === 'stopped' || ev.stopped === true ? 'stopped' : 'partial');
  machine.result = buildResult(machine, 'partial', ev, at);
  effects.push({ type: 'persist_result', result: clone(machine.result) });
  effects.push({ type: 'notify_bridge', resultId: machine.resultId });
  effects.push({ type: 'disarm_watchdog' });
}

function applyAmbiguous(machine, ev, at, effects, kind) {
  if (machine.cancelRequested) {
    effects.push({ type: 'ack_late_result', resultId: ev.resultId ?? null });
    return;
  }
  if (machine.state === 'ambiguous') {
    machine.lastActivityAt = at;
    effects.push({ type: 'reconcile_submit', attempt: machine.attempt });
    return;
  }
  if (!transition(machine, ev, 'ambiguous', effects, kind, at)) return;
  flag(machine, 'ambiguous_submit');
  machine.ambiguousAt = at;
  machine.ambiguousReason = ev.reason ?? 'submit_outcome_unknown';
  machine.lastActivityAt = at;
  effects.push({ type: 'persist_job' });
  effects.push({ type: 'persist_ambiguous', attempt: machine.attempt, reason: machine.ambiguousReason });
  effects.push({ type: 'reconcile_submit', attempt: machine.attempt });
}

function applyCancel(machine, ev, at, effects, kind) {
  if (machine.cancelRequested) {
    effects.push({ type: 'ack_cancel', state: machine.state });
    return;
  }
  machine.cancelRequested = true;
  machine.cancelReason = ev.reason ?? 'operator';
  machine.cancelRequestedAt = at;
  const moved = transition(machine, ev, 'cancelled', effects, kind, at);
  if (!moved && machine.state !== 'cancelled') {
    // The transition table always allows cancel; if persisted state is
    // unknown/corrupt, cancellation still becomes terminal and monotonic
    // instead of leaving a live job with cancelRequested set.
    machine.state = 'cancelled';
    machine.terminalAt = at;
  }
  machine.terminalAt = at;
  machine.resultId = ev.resultId ?? defaultResultId(machine, 'cancelled');
  machine.result = buildResult(machine, 'cancelled', ev, at);
  effects.push({ type: 'persist_job' });
  effects.push({ type: 'request_stop', attempt: machine.attempt });
  effects.push({ type: 'ignore_late_results', resultId: machine.resultId });
  effects.push({ type: 'persist_result', result: clone(machine.result) });
  effects.push({ type: 'notify_bridge', resultId: machine.resultId });
  effects.push({ type: 'disarm_watchdog' });
}

function applyTimeoutEvent(machine, ev, at, effects, kind) {
  if (machine.cancelRequested) {
    effects.push({ type: 'ack_late_result', resultId: ev.resultId ?? null });
    return;
  }
  // Once SUBMIT_INTENT is persisted the click may already have happened even
  // if click_sent was never recorded (crash between click and journal write).
  const submitMayHaveHappened = machine.submitIntent != null;
  const accepted = machine.acceptedAt != null || stageRank(machine.state) > 0;
  if (machine.state === 'ambiguous') {
    applyTerminal(machine, 'timed_out', { ...ev, reason: ev.reason ?? 'ambiguous_unresolved' }, at, effects, kind);
    return;
  }
  if (submitMayHaveHappened && !accepted) {
    applyAmbiguous(machine, { ...ev, reason: ev.reason ?? 'acceptance_timeout', code: ev.code ?? 'acceptance_timeout' }, at, effects, kind);
    return;
  }
  if (accepted) {
    const hasAnswer = !!(machine.extraction && (machine.extraction.answer || machine.extraction.answerChars > 0));
    applyTerminal(machine, hasAnswer ? 'partial' : 'timed_out', { ...ev, reason: ev.reason ?? 'deadline' }, at, effects, kind);
    return;
  }
  applyTerminal(machine, 'timed_out', { ...ev, reason: ev.reason ?? 'deadline' }, at, effects, kind);
}

function applyFailure(machine, ev, at, effects, kind) {
  if (machine.cancelRequested) {
    effects.push({ type: 'ack_late_result', resultId: ev.resultId ?? null });
    return;
  }
  const submitMayHaveHappened = machine.submitIntent != null;
  const accepted = machine.acceptedAt != null || stageRank(machine.state) > 0;
  if (submitMayHaveHappened && !accepted && ev.definitive !== true) {
    applyAmbiguous(machine, { ...ev, reason: 'submit_outcome_unknown', code: ev.code ?? 'unknown_submit' }, at, effects, kind);
    return;
  }
  if (accepted && machine.extraction && (machine.extraction.answer || machine.extraction.answerChars > 0)) {
    applyPartial(machine, { ...ev, reason: ev.reason ?? ev.code ?? 'failed' }, at, effects, kind);
    return;
  }
  applyTerminal(machine, 'failed', ev, at, effects, kind);
}

function applyRetry(machine, ev, at, effects, kind) {
  if (machine.cancelRequested) {
    effects.push({ type: 'reject', reason: 'cancelled' });
    return;
  }
  if (machine.attempt >= machine.maxAttempts) {
    effects.push({ type: 'retry_exhausted', attempt: machine.attempt, maxAttempts: machine.maxAttempts });
    return;
  }
  // Retry is a recovery for an unknown submit outcome, never a way to re-open
  // the send path from a live/accepted job (which would allow a second click).
  if (machine.state !== 'ambiguous') {
    effects.push({ type: 'reject', reason: 'retry_not_allowed', state: machine.state });
    return;
  }
  const submitted = machine.submitIntent != null;
  if (submitted && ev.regenerate !== true) {
    effects.push({ type: 'retry_requires_regenerate', attempt: machine.attempt });
    return;
  }
  const regenerate = submitted && ev.regenerate === true;
  machine.attempt += 1;
  machine.submitIntent = null;
  machine.acceptedAt = null;
  machine.acceptanceEvidence = null;
  machine.extraction = null;
  machine.mediaPending = false;
  machine.deferredComplete = null;
  machine.resumeState = null;
  machine.parkedReason = null;
  machine.ambiguousAt = null;
  machine.attentionAt = null;
  machine.submittedAt = null;
  machine.pendingReconnect = false;
  machine.enqueuedAt = at;
  machine.workAnchorAt = at;
  machine.state = restState(kind);
  machine.lastActivityAt = at;
  effects.push({ type: 'persist_job' });
  effects.push({ type: 'reset_turn', attempt: machine.attempt });
  if (regenerate) effects.push({ type: 'click_regenerate', attempt: machine.attempt });
}

function applyAck(machine, ev, effects) {
  const resultId = ev.resultId ?? machine.resultId ?? null;
  if (!resultId) {
    effects.push({ type: 'ack_unknown', resultId: null });
    return;
  }
  machine.ackedResults = machine.ackedResults || {};
  if (machine.ackedResults[resultId]) return;
  machine.ackedResults[resultId] = true;
  machine.ackedResultId = resultId;
  effects.push({ type: 'drop_result', resultId });
}

function applyReconnect(machine, ev, at, effects, kind) {
  const inflight = normalizeInflight(ev);
  machine.pendingReconnect = false;
  if (inflight == null) {
    machine.pendingReconnect = true;
    effects.push({ type: 'persist_job' });
    effects.push({ type: 'reconnect_unverified', jobId: machine.id });
    return;
  }
  if (machine.id != null && inflight.includes(machine.id)) {
    machine.lastReconnectAt = at;
    effects.push({ type: 'persist_job' });
    effects.push({ type: 'resume_inflight', id: machine.id });
    return;
  }
  if (machine.state === 'parked' || (machine.task && machine.task.phase === 'detached')) {
    effects.push({ type: 'reconcile_parked', conversationId: machine.conversationId, url: machine.conversationUrl });
    return;
  }
  applyTerminal(
    machine,
    'failed',
    { ...ev, code: 'extension_state_lost', reason: 'extension_state_lost', definitive: true },
    at,
    effects,
    kind,
  );
}

function applyResume(machine, ev, at, effects, kind) {
  if (ev.conversationId != null && machine.conversationId != null && ev.conversationId !== machine.conversationId) {
    effects.push({ type: 'reject', reason: 'conversation_mismatch' });
    return;
  }
  if (machine.state === 'parked') {
    applyResumeParked(machine, ev, at, effects, kind);
    return;
  }
  if (machine.state !== 'needs_user' && machine.state !== 'ambiguous') {
    effects.push({ type: 'reject', reason: 'not_resumable', state: machine.state });
    return;
  }
  let target = machine.resumeState;
  if (target === 'needs_user' || target === 'parked') target = null;
  if (machine.acceptedAt != null) {
    // Acceptance is durable evidence: never resume into `submitting`, whose
    // short acceptance deadline would kill an already-accepted turn.
    if (target == null || stageRank(target) === 0) target = 'streaming';
  } else if (machine.submitIntent != null) {
    target = 'submitting';
  }
  if (target == null) target = restState(kind);
  if (!transition(machine, ev, target, effects, kind, at)) return;
  machine.resumeState = null;
  machine.attentionReason = null;
  machine.ambiguousAt = null;
  machine.workAnchorAt = at;
  if (machine.state === 'queued') machine.enqueuedAt = at;
  machine.lastActivityAt = at;
  effects.push({ type: 'persist_job' });
  effects.push({ type: 'reattach_tab', conversationId: machine.conversationId, url: machine.conversationUrl });
}

function applyEpochFence(machine, ev, at, effects, kind) {
  const epoch = ev.epoch;
  if (epoch == null || !Number.isFinite(epoch)) {
    effects.push({ type: 'reject', reason: 'invalid_epoch' });
    return;
  }
  if (epoch < machine.epoch) {
    effects.push({ type: 'reject', reason: 'stale_epoch', epoch: machine.epoch, eventEpoch: epoch });
    return;
  }
  if (epoch === machine.epoch) {
    effects.push({ type: 'note_epoch', epoch });
    return;
  }
  machine.epoch = epoch;
  machine.lease = null;
  const uncertainSubmit = machine.submitIntent != null && machine.acceptedAt == null;
  if (uncertainSubmit) {
    applyAmbiguous(machine, { ...ev, reason: 'epoch_fence', code: 'epoch_fence' }, at, effects, kind);
  } else if (machine.submitIntent == null && machine.state === 'submitting') {
    machine.state = restState(kind);
  }
  machine.lastActivityAt = at;
  effects.push({ type: 'persist_job' });
  effects.push({ type: 'reconcile_after_fence', epoch });
}

function applyLease(machine, ev, at, effects) {
  if (ev.epoch != null && ev.epoch !== machine.epoch) {
    effects.push({
      type: 'reject',
      reason: ev.epoch < machine.epoch ? 'stale_epoch' : 'future_epoch',
      epoch: machine.epoch,
      eventEpoch: ev.epoch,
    });
    return;
  }
  if (ev.release === true) {
    machine.lease = null;
    effects.push({ type: 'lease_released', owner: ev.owner ?? null });
    return;
  }
  const owner = ev.owner ?? 'unknown';
  const ttlMs = Math.max(1, ev.ttlMs ?? ev.ttl ?? 30_000);
  const current = machine.lease;
  if (current && current.owner !== owner && current.expiresAt != null && at <= current.expiresAt) {
    effects.push({ type: 'reject', reason: 'lease_held', owner: current.owner, expiresAt: current.expiresAt });
    return;
  }
  machine.lease = { owner, epoch: machine.epoch, expiresAt: at + ttlMs, renewedAt: at };
  effects.push({ type: 'lease_granted', owner, epoch: machine.epoch, expiresAt: machine.lease.expiresAt });
}

function applyDeadlineEvent(machine, ev, at, effects, kind) {
  const info = deadlineFor(machine, at);
  if (!info) {
    effects.push({ type: 'ignore_deadline', reason: machine.state === 'parked' ? 'parked' : 'terminal' });
    return;
  }
  if (at < info.at && ev.expired !== true) {
    effects.push({ type: 'deadline_not_due', kind: info.kind, at: info.at });
    return;
  }
  applyDeadline(machine, info, at, effects, kind);
}

function applyDeadline(machine, info, at, effects, kind) {
  if (machine.state === 'parked') {
    effects.push({ type: 'ignore_deadline', reason: 'parked' });
    return;
  }
  const submitMayHaveHappened = machine.submitIntent != null;
  const accepted = machine.acceptedAt != null || stageRank(machine.state) > 0;

  if (machine.state === 'needs_user') {
    const serverSide = (machine.task && machine.task.active) || (machine.deepResearch && machine.deepResearch.active);
    if (serverSide) {
      machine.resumeState = machine.state;
      machine.parkedReason = 'approval_timeout';
      if (machine.deepResearch.active && machine.deepResearch.phase === 'needs_approval') machine.deepResearch.phase = 'parked';
      if (machine.task.active && machine.task.phase === 'needs_approval') machine.task.phase = 'parked';
      if (transition(machine, { type: 'deadline' }, 'parked', effects, kind, at)) {
        machine.lastActivityAt = at;
        effects.push({ type: 'persist_job' });
        effects.push({ type: 'persist_parked', conversationId: machine.conversationId, url: machine.conversationUrl, reason: 'approval_timeout' });
        effects.push({ type: 'notify_parked', reason: 'approval_timeout' });
        effects.push({ type: 'disarm_watchdog' });
      }
      return;
    }
    applyTerminal(machine, 'timed_out', { reason: 'needs_user_timeout' }, at, effects, kind);
    return;
  }
  if (machine.state === 'ambiguous') {
    applyTerminal(machine, 'timed_out', { reason: 'ambiguous_unresolved' }, at, effects, kind);
    return;
  }
  if (submitMayHaveHappened && !accepted) {
    applyAmbiguous(machine, { reason: 'acceptance_timeout', code: 'acceptance_timeout' }, at, effects, kind);
    return;
  }
  if (accepted) {
    const hasAnswer = !!(machine.extraction && (machine.extraction.answer || machine.extraction.answerChars > 0));
    applyTerminal(machine, hasAnswer ? 'partial' : 'timed_out', { reason: info.kind === 'streaming' ? 'stream_stall' : 'deadline', deadline: info.kind }, at, effects, kind);
    return;
  }
  applyTerminal(machine, 'timed_out', { reason: 'deadline', deadline: info.kind }, at, effects, kind);
}

function applyDeepResearchPlan(machine, ev, at, effects, kind) {
  machine.deepResearch.active = true;
  machine.deepResearch.plan = clone(ev.plan ?? null);
  machine.deepResearch.conversationUrl = ev.conversationUrl ?? machine.conversationUrl;
  machine.lastActivityAt = at;
  const auto = ev.autoStart === true || ev.policy === 'auto' || machine.deepResearch.policy === 'auto';
  if (auto) {
    machine.deepResearch.phase = 'auto_started';
    machine.deepResearch.autoStarted = true;
    machine.deepResearch.needsApproval = false;
    advanceOrKeep(machine, ev, 'thinking', at, effects, kind);
    effects.push({ type: 'note_auto_start' });
  } else {
    machine.deepResearch.phase = 'needs_approval';
    machine.deepResearch.needsApproval = true;
    if (machine.state !== 'needs_user' && machine.state !== 'parked') machine.resumeState = machine.state;
    if (!transition(machine, ev, 'needs_user', effects, kind, at)) return;
    effects.push({ type: 'persist_job' });
    effects.push({ type: 'notify_needs_approval', plan: clone(machine.deepResearch.plan), conversationId: machine.conversationId });
  }
}

function applyApprove(machine, ev, at, effects, kind) {
  // A parked job has lost its observation session and possibly its tab: the
  // approval must resume it first (resume_parked -> needs_user), otherwise the
  // plan would be marked approved while the machine stays parked.
  if (machine.state === 'parked') {
    effects.push({ type: 'reject', reason: 'parked_requires_resume' });
    return;
  }
  if (machine.deepResearch.active && (machine.deepResearch.phase === 'needs_approval' || machine.deepResearch.needsApproval === true)) {
    machine.deepResearch.phase = 'approved';
    machine.deepResearch.needsApproval = false;
    machine.deepResearch.approvedAt = at;
    machine.lastActivityAt = at;
    if (machine.state === 'needs_user' && !transition(machine, ev, 'thinking', effects, kind, at)) return;
    effects.push({ type: 'persist_job' });
    effects.push({ type: 'click_start_research', plan: clone(machine.deepResearch.plan) });
    return;
  }
  if (machine.task.active && (machine.task.phase === 'needs_approval' || machine.task.needsApproval === true)) {
    machine.task.phase = 'running';
    machine.task.approvedAt = at;
    machine.task.needsApproval = false;
    machine.lastActivityAt = at;
    if (machine.state === 'needs_user' && !transition(machine, ev, 'thinking', effects, kind, at)) return;
    effects.push({ type: 'persist_job' });
    effects.push({ type: 'approve_task', taskId: machine.task.id });
    return;
  }
  effects.push({ type: 'reject', reason: 'nothing_to_approve' });
}

function applyAutoStart(machine, ev, at, effects, kind) {
  machine.lastActivityAt = at;
  if (machine.surface === 'task' || (machine.task && machine.task.active)) {
    // Tasks never auto-approve: record the observation, keep waiting for approve.
    if (machine.task) machine.task.autoStarted = true;
    effects.push({ type: 'reject', reason: 'task_requires_explicit_approval' });
    effects.push({ type: 'surface_needs_review', reason: 'auto_start_observed', taskId: machine.task ? machine.task.id : null });
    return;
  }
  machine.deepResearch.active = true;
  machine.deepResearch.autoStarted = true;
  machine.deepResearch.needsApproval = false;
  if (machine.deepResearch.phase === 'needs_approval' && machine.deepResearch.approvedAt == null) {
    machine.deepResearch.unapprovedAutoStart = true;
  }
  machine.deepResearch.phase = 'auto_started';
  advanceOrKeep(machine, ev, 'thinking', at, effects, kind);
  effects.push({ type: 'note_auto_start' });
  if (machine.deepResearch.unapprovedAutoStart) {
    effects.push({ type: 'surface_needs_review', reason: 'deep_research_auto_started_without_approval' });
  }
}

function applyPark(machine, ev, at, effects, kind) {
  if (machine.cancelRequested) {
    effects.push({ type: 'reject', reason: 'cancelled' });
    return;
  }
  // A second park must not overwrite the original resume target with
  // `parked` (which would make resume_parked a parked->parked no-op).
  if (machine.state === 'parked') {
    effects.push({ type: 'reject', reason: 'already_parked', resumeState: machine.resumeState ?? null });
    return;
  }
  machine.resumeState = machine.state;
  machine.parkedReason = ev.reason ?? 'operator';
  if (machine.deepResearch && machine.deepResearch.active) {
    machine.deepResearch.phase = ev.detached === true ? 'detached' : 'parked';
  }
  if (machine.task && machine.task.active) {
    machine.task.phase = ev.detached === true ? 'detached' : 'parked';
    if (ev.detached === true) machine.task.detached = true;
  }
  if (!transition(machine, ev, 'parked', effects, kind, at)) return;
  machine.lastActivityAt = at;
  effects.push({ type: 'persist_job' });
  effects.push({ type: 'persist_parked', conversationId: machine.conversationId, url: machine.conversationUrl, reason: machine.parkedReason });
  effects.push({ type: 'disarm_watchdog' });
}

function applyResumeParked(machine, ev, at, effects, kind) {
  if (machine.state !== 'parked') {
    effects.push({ type: 'reject', reason: 'not_parked', state: machine.state });
    return;
  }
  let target = machine.resumeState ?? 'thinking';
  if (machine.task && (machine.task.needsApproval || machine.task.phase === 'needs_approval')) target = 'needs_user';
  else if (machine.deepResearch && machine.deepResearch.needsApproval) target = 'needs_user';
  if (!transition(machine, ev, target, effects, kind, at)) {
    target = 'thinking';
    if (!transition(machine, ev, target, effects, kind, at)) return;
  }
  machine.resumeState = null;
  machine.parkedReason = null;
  machine.workAnchorAt = at;
  if (machine.state === 'queued') machine.enqueuedAt = at;
  machine.lastActivityAt = at;
  // Approval intent survives the park: the phase may report running (the
  // server-side plan can already be executing) while needsApproval stays set,
  // so an explicit `approve` still succeeds after resume.
  if (machine.deepResearch && (machine.deepResearch.phase === 'parked' || machine.deepResearch.phase === 'detached')) {
    machine.deepResearch.phase = 'running';
  }
  if (machine.task && (machine.task.phase === 'parked' || machine.task.phase === 'detached')) {
    machine.task.phase = machine.task.needsApproval ? 'needs_approval' : 'running';
    machine.task.detached = false;
  }
  effects.push({ type: 'persist_job' });
  effects.push({ type: 'reconcile_parked', conversationId: machine.conversationId, url: machine.conversationUrl });
}

function applyTaskEvent(machine, ev, at, effects, kind) {
  if (machine.surface !== 'task') {
    effects.push({ type: 'reject', reason: 'surface_mismatch', expected: 'task', actual: machine.surface });
    return;
  }
  if (!machine.task.active && ev.type !== 'task_started') {
    effects.push({ type: 'reject', reason: 'task_not_started' });
    return;
  }
  machine.lastActivityAt = at;

  switch (ev.type) {
    case 'task_started': {
      machine.task.active = true;
      machine.task.id = ev.taskId ?? machine.task.id;
      machine.task.handle = ev.handle ?? machine.task.handle ?? machine.task.id;
      machine.task.phase = 'running';
      if (machine.acceptedAt == null) {
        machine.acceptedAt = at;
        machine.acceptanceEvidence = { taskStarted: true };
      }
      if (machine.state !== 'accepted' && stageRank(machine.state) === 0 && machine.state !== 'parked') {
        if (!transition(machine, ev, 'accepted', effects, kind, at)) return;
      }
      effects.push({ type: 'persist_job' });
      break;
    }
    case 'task_running': {
      machine.task.phase = 'running';
      if (machine.state === 'accepted') {
        if (!transition(machine, ev, 'thinking', effects, kind, at)) return;
      }
      effects.push({ type: 'persist_job' });
      break;
    }
    case 'task_needs_approval': {
      machine.task.phase = 'needs_approval';
      machine.task.needsApproval = true;
      if (machine.state !== 'needs_user' && machine.state !== 'parked') machine.resumeState = machine.state;
      if (!transition(machine, ev, 'needs_user', effects, kind, at)) return;
      effects.push({ type: 'persist_job' });
      effects.push({ type: 'notify_task_approval', taskId: machine.task.id, plan: clone(ev.plan ?? null) });
      break;
    }
    case 'task_detached': {
      machine.task.phase = 'detached';
      machine.task.detached = true;
      if (machine.state !== 'parked') machine.resumeState = machine.state;
      if (!transition(machine, ev, 'parked', effects, kind, at)) return;
      effects.push({ type: 'persist_job' });
      effects.push({ type: 'persist_parked', conversationId: machine.conversationId, url: machine.conversationUrl, reason: 'task_detached' });
      effects.push({ type: 'disarm_watchdog' });
      break;
    }
    case 'task_progress': {
      machine.task.progress = clone(ev.progress ?? ev.value ?? null);
      effects.push({ type: 'note_task_progress', taskId: machine.task.id, progress: clone(machine.task.progress) });
      break;
    }
    case 'task_artifact': {
      const artifact = clone(ev.artifact ?? { kind: ev.kind ?? null, path: ev.path ?? null, mime: ev.mime ?? null });
      const key = artifact.path ?? artifact.url ?? artifact.hash ?? null;
      const exists = machine.task.artifacts.some((a) => (a.path ?? a.url ?? a.hash ?? null) === key && key != null);
      if (!exists) machine.task.artifacts.push(artifact);
      effects.push({ type: 'persist_artifact', artifact });
      break;
    }
    case 'task_complete': {
      const evidence = ev.evidence ?? (ev.positive === true ? { positive: true } : null);
      const positive =
        ev.positive === true ||
        (evidence && (evidence.report === true || evidence.artifact === true || evidence.positive === true)) ||
        machine.task.artifacts.length > 0;
      if (!positive) {
        effects.push({ type: 'reject', reason: 'no_positive_evidence' });
        break;
      }
      machine.task.phase = 'complete';
      applyTerminal(machine, 'completed', { ...ev, reason: ev.reason ?? 'task_complete' }, at, effects, kind);
      break;
    }
    case 'task_failed': {
      machine.task.phase = 'failed';
      if (machine.cancelRequested) {
        effects.push({ type: 'ack_late_result', resultId: ev.resultId ?? null });
        break;
      }
      const hasAnswer = !!(machine.extraction && (machine.extraction.answer || machine.extraction.answerChars > 0));
      if (hasAnswer) {
        applyPartial(machine, { ...ev, reason: ev.code ?? 'task_failed' }, at, effects, kind);
      } else {
        applyTerminal(machine, 'failed', { ...ev, code: ev.code ?? 'task_failed' }, at, effects, kind);
      }
      break;
    }
    default: {
      effects.push({ type: 'reject', reason: 'unhandled_task_event', eventType: ev.type });
      break;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Terminal helpers                                                           */
/* -------------------------------------------------------------------------- */

function applyTerminal(machine, state, meta, at, effects, kind) {
  if (machine.cancelRequested && state !== 'cancelled') {
    effects.push({ type: 'ack_late_result', resultId: meta.resultId ?? null });
    return false;
  }
  if (!transition(machine, { type: meta.type ?? 'result' }, state, effects, kind, at)) return false;
  machine.terminalAt = at;
  machine.resultId = meta.resultId ?? defaultResultId(machine, state);
  if (meta.resultId) machine.appliedResults[meta.resultId] = true;
  if (meta.code) machine.errorCode = meta.code;
  machine.result = buildResult(machine, state, meta, at);
  effects.push({ type: 'persist_result', result: clone(machine.result) });
  effects.push({ type: 'notify_bridge', resultId: machine.resultId });
  effects.push({ type: 'disarm_watchdog' });
  return true;
}

function terminalEffects(machine, ev) {
  switch (ev.type) {
    case 'ack':
      return [{ type: 'drop_result', resultId: ev.resultId ?? machine.resultId ?? null, terminal: true }];
    case 'cancel':
      return [{ type: 'ack_cancel', state: machine.state }];
    case 'reconnect':
    case 'resume':
      return [{ type: 'ack_result', resultId: machine.resultId ?? null, terminal: true }];
    default:
      if (RESULT_EVENTS.has(ev.type)) {
        return [{ type: 'ack_late_result', resultId: ev.resultId ?? machine.resultId ?? null, eventType: ev.type }];
      }
      return [{ type: 'reject', reason: 'terminal_immutable', state: machine.state }];
  }
}

/* -------------------------------------------------------------------------- */
/* State helpers                                                              */
/* -------------------------------------------------------------------------- */

function baseMachine(seed, kind) {
  const createdAt = seed.createdAt ?? 0;
  const surface = seed.surface === 'task' ? 'task' : 'chat';
  const machine = {
    kind,
    id: seed.id ?? null,
    surface,
    method: seed.method ?? 'ask',
    mode: seed.mode ?? 'auto',
    promptHash: seed.promptHash ?? null,
    prompt: seed.prompt ?? null,
    conversationId: seed.conversationId ?? null,
    conversationUrl:
      seed.conversationUrl ??
      (seed.conversationId ? `https://gemini.google.com/app/${seed.conversationId}` : null),
    createdAt,
    updatedAt: createdAt,
    lastActivityAt: createdAt,
    state: kind === 'turn' ? 'idle' : 'queued',
    attempt: 1,
    maxAttempts: seed.maxAttempts ?? 2,
    budgets: { ...(seed.budgets ?? {}) },
    submitIntent: null,
    clickCount: 0,
    acceptedAt: null,
    submittedAt: null,
    enqueuedAt: null,
    attentionAt: null,
    workAnchorAt: null,
    acceptanceEvidence: null,
    terminalAt: null,
    resultId: null,
    ackedResultId: null,
    appliedResults: {},
    ackedResults: {},
    result: null,
    extraction: null,
    cancelRequested: false,
    cancelReason: null,
    cancelRequestedAt: null,
    epoch: seed.epoch ?? 0,
    lease: null,
    seen: {},
    lastSeq: {},
    resumeState: null,
    parkedReason: null,
    attentionReason: null,
    ambiguousAt: null,
    ambiguousReason: null,
    mediaPending: false,
    deferredComplete: null,
    pendingReconnect: false,
    flags: [],
    deepResearch: {
      active: false,
      phase: 'idle',
      plan: null,
      policy: seed.deepResearchPolicy ?? 'approve',
      approvedAt: null,
      needsApproval: false,
      autoStarted: false,
      unapprovedAutoStart: false,
    },
    task: {
      active: false,
      id: null,
      handle: null,
      phase: 'idle',
      progress: null,
      artifacts: [],
      detached: false,
      needsApproval: false,
      approvedAt: null,
      autoStarted: false,
    },
    baseline: kind === 'turn' ? normalizeBaseline(seed.baseline) : (seed.baseline ?? null),
    tabId: seed.tabId ?? null,
  };
  return machine;
}

function transition(machine, event, to, effects, kind, at) {
  if (machine.state === to) return true;
  const table = kind === 'turn' ? TURN_TRANSITIONS : JOB_TRANSITIONS;
  const from = machine.state;
  const allowed = table[from] ?? [];
  if (!allowed.includes(to)) {
    effects.push({ type: 'reject', reason: 'illegal_transition', from, to, event: event.type });
    return false;
  }
  machine.state = to;
  if (to === 'needs_user' && from !== 'needs_user') machine.attentionAt = at;
  if (from === 'needs_user' && to !== 'needs_user' && to !== 'parked') {
    // Leaving attention by any path invalidates the captured resume target and
    // its deadline anchor; a stale target must never re-enter `submitting`
    // after acceptance. Attention time does not consume the work ceiling.
    machine.resumeState = null;
    machine.attentionAt = null;
    machine.workAnchorAt = at;
  }
  if (isTerminal(to)) machine.terminalAt = at;
  return true;
}

function advanceStage(machine, ev, target, at, effects, kind) {
  const current = machine.state;
  if (current === target) {
    machine.lastActivityAt = at;
    effects.push({ type: 'persist_job' });
    return true;
  }
  if (stageRank(current) > stageRank(target)) {
    machine.lastActivityAt = at;
    effects.push({ type: 'ignore_regression', from: current, to: target });
    return false;
  }
  if (!transition(machine, ev, target, effects, kind, at)) return false;
  machine.lastActivityAt = at;
  effects.push({ type: 'persist_job' });
  return true;
}

function advanceOrKeep(machine, ev, target, at, effects, kind) {
  if (machine.state === target || stageRank(machine.state) >= stageRank(target)) {
    machine.lastActivityAt = at;
    effects.push({ type: 'persist_job' });
    return;
  }
  if (transition(machine, ev, target, effects, kind, at)) {
    machine.lastActivityAt = at;
    effects.push({ type: 'persist_job' });
  }
}

function armDeadline(machine, at) {
  const info = deadlineFor(machine, at);
  if (!info) return { type: 'disarm_watchdog' };
  return { type: 'arm_watchdog', kind: info.kind, at: info.at, budgetMs: info.budgetMs };
}

function buildResult(machine, state, meta, at) {
  const extraction = machine.extraction ?? {};
  const task = machine.task ?? {};
  const handle = {
    job_id: machine.id ?? null,
    conversation_id: machine.conversationId ?? meta.conversationId ?? null,
    conversation_url: machine.conversationUrl ?? null,
    task_id: task.active ? task.id ?? null : null,
  };
  return {
    schema: 'gemini.result.v1',
    job_id: machine.id ?? null,
    conversation_id: handle.conversation_id,
    conversation_url: handle.conversation_url,
    state,
    status: statusFor(state),
    ok: state === 'completed',
    handle,
    answer: extraction.answer ?? '',
    answer_chars: extraction.answerChars ?? (extraction.answer ?? '').length,
    citations: clone(extraction.citations ?? []),
    media: clone(extraction.media ?? []),
    artifacts: clone(task.artifacts ?? []),
    flags: [...(machine.flags ?? [])],
    reason: meta.reason ?? null,
    error: meta.code ? { code: meta.code } : null,
    attempt: machine.attempt,
    task: task.active ? { id: task.id ?? null, phase: task.phase ?? null, detached: task.detached === true } : null,
    deep_research: machine.deepResearch && machine.deepResearch.active ? { phase: machine.deepResearch.phase } : null,
    timing: { elapsed_ms: Math.max(0, at - (machine.createdAt ?? at)) },
  };
}

function statusFor(state) {
  switch (state) {
    case 'completed':
      return 'complete';
    case 'partial':
      return 'partial';
    case 'cancelled':
      return 'cancelled';
    case 'timed_out':
      return 'timed_out';
    case 'failed':
      return 'failed';
    default:
      return 'generating';
  }
}

function normalizeBaseline(baseline = {}) {
  const b = baseline && typeof baseline === 'object' ? baseline : {};
  return {
    userTurns: b.userTurns ?? b.userCount ?? 0,
    assistantTurns: b.assistantTurns ?? b.assistantCount ?? b.modelTurns ?? 0,
    lastUserTurnId: b.lastUserTurnId ?? null,
    lastAssistantTurnId: b.lastAssistantTurnId ?? b.lastModelTurnId ?? null,
    conversationPath: b.conversationPath ?? b.path ?? null,
    composerEmpty: b.composerEmpty ?? true,
    answerFingerprint: b.answerFingerprint ?? b.fingerprint ?? null,
    capturedAt: b.capturedAt ?? 0,
  };
}

function checkBaselineEvidence(baseline, evidence = {}) {
  if (baseline == null || evidence == null) return { ok: true };
  const b = normalizeBaseline(baseline);
  if (evidence.matchesBaseline === true) return { ok: false, reason: 'matches_baseline' };
  if (evidence.turnId != null) {
    if (evidence.turnId === b.lastUserTurnId) return { ok: false, reason: 'stale_user_turn' };
    if (evidence.turnId === b.lastAssistantTurnId) return { ok: false, reason: 'stale_assistant_turn' };
  }
  if (evidence.userTurns != null && evidence.userTurns <= b.userTurns) {
    return { ok: false, reason: 'no_new_user_turn' };
  }
  if (evidence.assistantTurns != null && evidence.assistantTurns <= b.assistantTurns) {
    return { ok: false, reason: 'no_new_assistant_turn' };
  }
  return { ok: true };
}

function fenceCheck(machine, ev, now) {
  // Cancel is the operator kill switch: it is never fenced by a stale lease.
  if (ev.type === 'epoch_fence' || ev.type === 'lease' || ev.type === 'cancel') return null;
  if (ev.epoch != null && ev.epoch !== machine.epoch) {
    return ev.epoch < machine.epoch ? 'stale_epoch' : 'future_epoch';
  }
  const leaseRef =
    ev.lease ?? (ev.leaseOwner != null ? { owner: ev.leaseOwner, epoch: ev.leaseEpoch } : null);
  if (leaseRef) {
    const held = machine.lease;
    if (!held) return 'stale_lease';
    if (held.expiresAt != null && now > held.expiresAt) return 'stale_lease';
    const owner = typeof leaseRef === 'string' ? leaseRef : leaseRef.owner;
    if (owner != null && owner !== held.owner) return 'stale_lease';
    if (leaseRef.epoch != null && leaseRef.epoch !== held.epoch) return 'stale_lease';
  }
  return null;
}

function normalizeInflight(ev) {
  const source = ev.inflightIds ?? ev.inflight ?? null;
  if (source == null) return null;
  if (!Array.isArray(source)) return null;
  return source.map((entry) => (entry && typeof entry === 'object' ? entry.id : entry)).filter((id) => id != null);
}

function restState(kind) {
  return kind === 'turn' ? 'idle' : 'queued';
}

function stageRank(state) {
  return STAGE_RANK[state] ?? 0;
}

function defaultResultId(machine, state) {
  return `${machine.id ?? 'turn'}:${state}:${machine.attempt ?? 1}`;
}

function flag(machine, name) {
  machine.flags = machine.flags || [];
  if (!machine.flags.includes(name)) machine.flags.push(name);
}

function eventKey(ev) {
  if (ev.eventId != null) return `e:${ev.eventId}`;
  if (ev.requestId != null && ev.seq != null) return `r:${ev.requestId}:${ev.seq}`;
  if (ev.id != null && ev.seq != null) return `r:${ev.id}:${ev.seq}`;
  return null;
}

/**
 * Control-plane events are exempt from seq monotonicity: an operator cancel,
 * approval or park must apply even if a newer content event was already seen.
 */
const SEQ_EXEMPT_EVENTS = Object.freeze(
  new Set([
    'cancel',
    'approve',
    'park',
    'resume_parked',
    'resume',
    'retry',
    'deadline',
    'epoch_fence',
    'lease',
    'ack',
    'reconnect',
    'transport_lost',
  ]),
);

function isStaleSeq(machine, ev) {
  if (ev.requestId == null || ev.seq == null) return false;
  if (SEQ_EXEMPT_EVENTS.has(ev.type)) return false;
  const last = machine.lastSeq ? machine.lastSeq[ev.requestId] : undefined;
  return last != null && ev.seq <= last;
}

function normalizeEvent(event) {
  if (typeof event === 'string') return { type: event };
  if (event && typeof event === 'object' && typeof event.type === 'string') return event;
  return null;
}

function resolveNow(state, event, now) {
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (event && typeof event.at === 'number' && Number.isFinite(event.at)) return event.at;
  if (typeof state.updatedAt === 'number') return state.updatedAt;
  if (typeof state.createdAt === 'number') return state.createdAt;
  return 0;
}

function wrap(kind, machine, effects) {
  return kind === 'turn' ? { turn: machine, effects } : { job: machine, effects };
}

function freezeTable(table) {
  const out = {};
  for (const [key, value] of Object.entries(table)) out[key] = Object.freeze([...value]);
  return Object.freeze(out);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = clone(value[key]);
    return out;
  }
  return value;
}
