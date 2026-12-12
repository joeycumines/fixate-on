import {USAGE_TOKEN_FIELDS, type UsageSnapshot} from './accounting.ts';
import {buildRetractionNotice} from './recovery-pressure.ts';
import {claimQualityLabel} from './claim-vocabulary.ts';
import {
  applyCumulativeUsage,
  applyMessageUsage,
  prepareMessageUsage,
  type MessageUsagePreparation,
  type MessageUsageUpdate,
} from './state-usage.ts';
import {
  copyUsageReceipts,
  copyPendingSessionUsage,
  type PendingSessionUsage,
} from './usage-receipts.ts';
import {
  type ClaimRecord,
  type GoalMode,
  type GoalState,
  type GoalStatus,
  type MutationOptions,
  type NoticeKind,
  type PauseOptions,
  type ResumeOptions,
  type ControlResult,
  type CommitTransition,
  type StateMachineCallbacks,
  TERMINAL_STATUSES,
  TRANSITION_TABLE,
  type TransitionOptions,
  type TransitionResult,
  type TransitionSource,
} from './goal-types.ts';

// History, notice, and claim caps are machine-internal bounds enforced by the class.
const MAX_HISTORY_ENTRIES = 100;
const MAX_PENDING_NOTICES = 10;
const MAX_MESSAGE_IDS = 1000;
const MAX_CLAIMS_ENTRIES = 100;
const MAX_CLAIM_EVIDENCE_ITEMS = 64;
const MAX_CLAIM_TEXT_LENGTH = 4000;
const MAX_CLAIM_TARGET_LENGTH = 2000;
const USAGE_LIMITS = {
  history: MAX_HISTORY_ENTRIES,
  notices: MAX_PENDING_NOTICES,
  messages: MAX_MESSAGE_IDS,
};

export function applyObjectiveEdit(
  goal: GoalState,
  edit: NonNullable<TransitionOptions['edit']>,
): void {
  goal.condition = edit.condition;
  goal.kickoffAdmissionPending = edit.kickoffAdmissionPending;
  goal.objectiveUpdatedPending = true;
  goal.lastStatus = 'Goal objective updated.';
}

function capBoundedText(value: string, max: number): string {
  if (value.length <= max) return value;
  const suffix = '…';
  let end = Math.max(0, max - suffix.length);
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, end) + suffix;
}

export {
  TERMINAL_STATUSES,
  TRANSITION_TABLE,
  MAX_LIVE_GOALS,
} from './goal-types.ts';
export type {
  GoalStatus,
  GoalMode,
  GoalLifecycleEvent,
  GoalProgressNote,
  ContinuationClaim,
  NoticeKind,
  PendingNotice,
  GoalProposal,
  ClaimActor,
  ClaimCheckPath,
  ClaimCheckVerdict,
  ClaimOutcomeStatus,
  ClaimCheck,
  ClaimOutcome,
  ClaimRecord,
  TransitionSource,
  PendingIntent,
  ExecutionContext,
  RunBaseline,
  FocusResult,
  GoalState,
  TransitionOptions,
  TransitionResult,
  MutationOptions,
  CommitTransition,
  StateMachineCallbacks,
} from './goal-types.ts';

/**
 * An async mutex that serializes operations. Synchronous operations
 * complete immediately (no queuing); operations with awaits cause
 * subsequent operations to wait in sequence.
 *
 * This prevents race conditions between a transition's await window (e.g.
 * onCommit persisting to disk) and a usage update or another transition.
 */
class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn);
    // Catch errors so a failed operation does not block subsequent ones.
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/**
 * The authoritative goal state machine. All mutations go through this class.
 *
 * Terminal statuses (budgetLimited, complete) cannot transition out.
 * Every semantic mutation increments the revision. All mutations are
 * serialized by the mutex. Snapshots are deep copies.
 * Budget-limited goals cannot be resumed.
 */
export class GoalStateMachine {
  private goal: GoalState;
  private revision: number;
  private controlEpoch = 0;
  private unrecorded = false;
  private activation?: {
    snapshot: Readonly<GoalState>;
    settled: Promise<void>;
  };
  private readonly mutex: AsyncMutex;
  private readonly callbacks: StateMachineCallbacks;

  constructor(goal: GoalState, callbacks: StateMachineCallbacks = {}) {
    this.goal = goal;
    this.revision = goal.revision;
    this.mutex = new AsyncMutex();
    this.callbacks = callbacks;
  }

  private get activationAt(): number {
    return this.goal.userCommandStartedAt ?? this.goal.createdAt;
  }

  // The host event stream is live and can lag native commands. Only an
  // explicit activation supersedes earlier input, never routine bookkeeping.
  acceptsHostInput(created?: number | null): boolean {
    return (
      created === undefined || created === null || created >= this.activationAt
    );
  }

  private recordActivation(startedAt?: number): void {
    if (startedAt !== undefined && startedAt > this.activationAt)
      this.goal.userCommandStartedAt = startedAt;
  }

  /** The current goal state. Read-only — do not mutate directly. */
  get state(): GoalState {
    return this.goal;
  }

  /** The current revision. Incremented on every semantic mutation. */
  get currentRevision(): number {
    return this.revision;
  }

  /** An edit queued behind an activation can address its successor revision.
   * All readers and execution paths stay on the last committed state. */
  get pendingActivation() {
    return this.activation;
  }

  /** Process-local lifecycle/user-command boundary for outstanding host work. */
  get currentControlEpoch(): number {
    return this.controlEpoch;
  }

  /**
   * Cancel outstanding decisions immediately, without pausing the goal. This
   * cannot wait for the mutation lock: its owner may be awaiting persistence
   * while a human message arrives. The epoch is process-local because no
   * asynchronous work survives a restart.
   */
  interruptWork(): void {
    this.controlEpoch++;
  }

  /**
   * Create an immutable snapshot for inspection or async operations.
   * Deep-copies mutable fields (history, messageIDs, pendingNotices).
   */
  snapshot(): Readonly<GoalState> {
    return {
      ...this.goal,
      usage: {...this.goal.usage},
      lastSessionUsage: this.goal.lastSessionUsage
        ? {...this.goal.lastSessionUsage}
        : this.goal.lastSessionUsage,
      artifactPointers: [...this.goal.artifactPointers],
      pendingProposal: this.goal.pendingProposal
        ? {
            ...this.goal.pendingProposal,
            artifactPointers: this.goal.pendingProposal.artifactPointers
              ? [...this.goal.pendingProposal.artifactPointers]
              : undefined,
          }
        : null,
      history: this.goal.history.map(entry => ({...entry})),
      pendingNotices: this.goal.pendingNotices.map(notice => ({...notice})),
      lastCheckpoint: this.goal.lastCheckpoint
        ? {...this.goal.lastCheckpoint}
        : null,
      checkpoints: this.goal.checkpoints.map(checkpoint => ({...checkpoint})),
      claims: this.goal.claims.map(c => ({
        ...c,
        check: {
          ...c.check,
          evidence: c.check.evidence ? [...c.check.evidence] : undefined,
        },
        outcome: {...c.outcome},
      })),
      lastClaim: this.goal.lastClaim
        ? {
            ...this.goal.lastClaim,
            check: {
              ...this.goal.lastClaim.check,
              evidence: this.goal.lastClaim.check.evidence
                ? [...this.goal.lastClaim.check.evidence]
                : undefined,
            },
            outcome: {...this.goal.lastClaim.outcome},
          }
        : null,
      messageIDs: new Set(this.goal.messageIDs),
      messageUsage: copyUsageReceipts(this.goal.messageUsage),
      pendingSessionUsage: copyPendingSessionUsage(
        this.goal.pendingSessionUsage,
      ),
      continuationClaim: this.goal.continuationClaim
        ? {...this.goal.continuationClaim}
        : null,
      executionContext: this.goal.executionContext
        ? {...this.goal.executionContext}
        : null,
    };
  }

  /**
   * Compare-and-swap (CAS) validation: verify whether the revision matches
   * an expected value to detect semantic mutations during async operations.
   *
   * @example
   * const rev = sm.currentRevision
   * await fetchLatestAssistantText(sessionID)
   * if (!sm.validateRevision(rev)) {
   *   // Stale — abort operation
   * }
   */
  validateRevision(expected: number): boolean {
    return this.revision === expected;
  }

  /**
   * Transition to a new status. Validates against the transition table,
   * increments the revision, applies the transition, and calls onCommit.
   */
  async transition(
    target: GoalStatus,
    opts: TransitionOptions,
  ): Promise<TransitionResult> {
    return this.mutex.run(() => this.transitionLocked(target, opts));
  }

  // Stops take effect immediately, including when the ledger is unavailable.
  // Stage decisions that change the terms, ownership or authorization of work.
  // Their control epoch and external effects belong to the same publication.
  private async commit(
    transition: CommitTransition,
    options: Pick<
      MutationOptions,
      'activationAt' | 'publishAfterAppend' | 'skipPersist'
    > & {
      previous?: GoalState;
      control?: boolean;
    } = {},
  ): Promise<TransitionResult> {
    const {previous, control, publishAfterAppend} = options;
    // A synchronous human interruption while appending must supersede the
    // caller's result. Never roll the epoch back or adopt a newer one.
    const result = {
      ok: true,
      revision: this.revision,
      controlEpoch: this.controlEpoch + (control ? 1 : 0),
    };
    const publishControl = () => {
      if (control) this.controlEpoch++;
      if (typeof publishAfterAppend === 'function') publishAfterAppend();
    };
    const write = options.skipPersist ? undefined : this.callbacks.onCommit;
    if (!write) {
      publishControl();
      return result;
    }
    const snapshot = this.snapshot();
    if (previous) {
      const next = this.goal;
      this.goal = previous;
      this.revision = previous.revision;
      const publish = () => {
        if (this.goal !== previous) return;
        this.goal = next;
        this.revision = next.revision;
        publishControl();
      };
      const attempt = write(snapshot, transition, publish);
      const activation = options.activationAt !== undefined;
      if (activation)
        this.activation = {snapshot, settled: attempt.catch(() => {})};
      try {
        await attempt;
        // A callback without a checkpoint may simply return after writing.
        publish();
      } finally {
        if (activation) this.activation = undefined;
      }
    } else {
      publishControl();
      this.unrecorded = true;
      await write(snapshot, transition);
    }
    this.unrecorded = false;
    return result;
  }

  private async retryControl(source: TransitionSource) {
    if (!this.unrecorded) return;
    const {status} = this.goal;
    await this.commit({
      source,
      from: status,
      to: status,
      detail: 'Recorded the current state after a failed write.',
    });
  }

  /** Resolve a control once, in arrival order with automatic transitions. */
  async pause(opts: PauseOptions): Promise<ControlResult> {
    return this.mutex.run(async () => {
      if (opts.guard && !opts.guard())
        return {ok: true, changed: false, snapshot: this.snapshot()};
      const {status, stopReason} = this.goal;
      let result: TransitionResult | undefined;
      if (status === 'active' || status === 'finalizing') {
        result = await this.transitionLocked('paused', opts);
      } else if (
        status === 'paused' &&
        opts.restate?.stopReasons.has(stopReason)
      ) {
        const restate = opts.restate;
        result = await this.mutateLocked(
          goal => {
            goal.stopReason = restate.stopReason ?? opts.stopReason;
            goal.stoppedAt = Date.now();
          },
          {source: opts.source, detail: restate.detail ?? opts.detail},
        );
      } else if (status === 'paused' || status === 'blocked') {
        await this.retryControl(opts.source);
      }
      return {
        ok: true,
        ...result,
        changed: result?.ok ?? false,
        snapshot: this.snapshot(),
      };
    });
  }

  async resume(opts: ResumeOptions): Promise<ControlResult> {
    return this.mutex.run(async () => {
      const snapshot = this.snapshot();
      const error = opts.validate?.(snapshot);
      if (error !== undefined)
        return {ok: false, changed: false, snapshot, error};
      if (snapshot.status === 'active') {
        // Already running still acknowledges a newer user command. Persist
        // its transcript boundary without restarting work or changing revision.
        if (
          opts.activationAt !== undefined &&
          opts.activationAt > this.activationAt
        )
          await this.mutateLocked(() => {}, {
            source: opts.source,
            activationAt: opts.activationAt,
            detail: 'User confirmed the running goal.',
            skipRevision: true,
          });
        else await this.retryControl(opts.source);
        opts.onAlreadyActive?.();
        return {
          ok: true,
          changed: false,
          snapshot: this.snapshot(),
          controlEpoch: this.controlEpoch,
        };
      }
      const result = await this.transitionLocked('active', opts);
      return {...result, changed: result.ok, snapshot: this.snapshot()};
    });
  }

  private async transitionLocked(
    target: GoalStatus,
    opts: TransitionOptions,
  ): Promise<TransitionResult> {
    if (opts.guard && !opts.guard(this.snapshot())) {
      return {ok: false, error: 'goal changed before the transition'};
    }
    const from = this.goal.status;
    const previousStopReason = this.goal.stopReason;

    if (
      opts.expectedRevision !== undefined &&
      opts.expectedRevision !== this.revision
    ) {
      return {ok: false, error: 'goal changed before the transition'};
    }

    if (opts.restart && target !== 'active') {
      return {ok: false, error: 'a run can only restart into active status'};
    }

    if (TERMINAL_STATUSES.has(from)) {
      return {
        ok: false,
        error: `goal is ${from} (terminal); it cannot transition to ${target}. Budget-limited goals are frozen until replaced.`,
      };
    }

    const allowed = TRANSITION_TABLE.get(from);
    if (!allowed || !allowed.has(target)) {
      return {
        ok: false,
        error: `transition ${from}→${target} is not permitted`,
      };
    }

    const previous = opts.activationAt !== undefined ? this.goal : undefined;
    if (previous) this.goal = this.snapshot();
    this.revision++;
    this.goal.revision = this.revision;
    this.goal.status = target;
    if (TERMINAL_STATUSES.has(target)) {
      this.goal.successorStepId = opts.successorStepId;
      this.goal.pendingProposal = null;
    }
    this.recordActivation(opts.activationAt);
    this.goal.updatedAt = Date.now();

    // The finalizing flag is set when the budget wrapup prompt is sent and
    // cleared upon prompt completion. If the goal transitions while the
    // prompt is in-flight (terminal event, user message), clear it here to
    // prevent idle/chat handlers from treating a paused goal as finalizing.
    this.goal.finalizing = false;
    this.goal.continuationClaim = null;

    if (target === 'active') {
      if (opts.edit) applyObjectiveEdit(this.goal, opts.edit);
      if (opts.restart) {
        this.goal.turnCount = 0;
        this.goal.pressureRung = undefined;
        if (opts.restart.kickoffAdmissionPending)
          this.goal.kickoffAdmissionPending = true;
      }
      this.goal.stopReason = '';
      this.goal.blockedReason = '';
      this.goal.noProgressTurns = 0;
      this.goal.noToolCallTurns = 0;
      // Clear per-turn tracking IDs with their counters. Retaining them would
      // make subsequent observations of the same message ID appear counted,
      // prematurely suppressing the brake until a new turn occurs.
      this.goal.lastCountedProgressMessageID = '';
      this.goal.stalledTurnCounted = false;
      this.goal.lastNoToolCallMessageID = '';
      // Mark any pre-resume assistant reply as already triaged so resuming
      // after pause/blocked/restart never re-triages a stale reply until a
      // new assistant turn arrives.
      if (this.goal.lastAssistantMessageID) {
        this.goal.lastTriagedAssistantMessageID =
          this.goal.lastAssistantMessageID;
      }
      this.goal.promptFailures = 0;
      delete this.goal.executionFailures;
      this.goal.budgetWrapupSent = false;
      // A fresh resume starts a fresh recovery budget and blocked streak.
      this.goal.blockedTurns = 0;
      this.goal.blockedAssertedThisTurn = false;
      if (!opts.keepRecoveryBudget) {
        this.goal.recoveryTurns = 0;
        this.goal.unchangedResults = 0;
        this.goal.lastCandidate = null;
        this.goal.lastFingerprint = null;
      }
      // Reset the consecutive fault streak so resuming does not inherit
      // pre-pause faults and settle unattested on the first new fault.
      this.goal.attestationFaults = 0;
      this.goal.attestationRetryAt = 0;
      this.goal.lastBlockedAttemptText = '';
      this.resumeClock();
      this.goal.stoppedAt = 0;
    } else if (target === 'complete') {
      this.resumeClock();
      this.goal.stoppedAt = 0;
      this.goal.finishedAt = Date.now();
      this.goal.blockedReason = '';
    } else if (target === 'budgetLimited') {
      this.goal.budgetLimitReported = true;
      this.pauseClock();
      this.markStopped();
    } else if (target === 'finalizing') {
      this.pauseClock();
      this.markStopped();
    } else {
      this.pauseClock();
      this.markStopped();
    }

    if (opts.stopReason !== undefined) this.goal.stopReason = opts.stopReason;
    if (opts.blockedReason !== undefined)
      this.goal.blockedReason = opts.blockedReason;
    if (target === 'paused' && opts.recoveryPause) {
      this.goal.unchangedResults = opts.recoveryPause.unchangedResults;
      this.goal.lastStatus = opts.recoveryPause.lastStatus;
    }

    this.goal.history.push({
      type: opts.historyType ?? target,
      detail: opts.detail ?? '',
      timestamp: Date.now(),
    });
    if (this.goal.history.length > MAX_HISTORY_ENTRIES) {
      this.goal.history.splice(
        0,
        this.goal.history.length - MAX_HISTORY_ENTRIES,
      );
    }

    return this.commit(
      {
        source: opts.source,
        from,
        to: target,
        ...(from === 'paused' ? {previousStopReason} : {}),
        detail: opts.detail ?? '',
      },
      {...opts, previous, control: true},
    );
  }

  /**
   * Apply a field mutation without changing status. Increments the
   * revision and calls onCommit. Used for objective edits, budget resets,
   * focus changes, etc.
   *
   * The mutation function receives a mutable copy of the goal; callers
   * must not retain references after mutate returns.
   */
  async mutate(
    fn: (goal: GoalState) => void,
    opts: MutationOptions,
  ): Promise<TransitionResult> {
    return this.mutex.run(() => this.mutateLocked(fn, opts));
  }

  private async updateNotices(
    fn: (goal: GoalState) => void,
    opts: MutationOptions,
  ): Promise<TransitionResult> {
    return this.mutex.run(() => this.mutateLocked(fn, opts, true));
  }

  private async mutateLocked(
    fn: (goal: GoalState) => void,
    opts: MutationOptions,
    notice = false,
  ): Promise<TransitionResult> {
    if (opts.guard && !opts.guard(this.snapshot())) {
      return {ok: false, error: 'goal changed before the mutation'};
    }
    // Only notice operations may still annotate a completion. Its revision
    // belongs to the pending archive, even while persistence is in flight.
    if (
      TERMINAL_STATUSES.has(this.goal.status) &&
      !(notice && this.goal.status === 'complete')
    ) {
      return {
        ok: false,
        error: `goal is ${this.goal.status} (terminal); it cannot be mutated.`,
      };
    }

    const previous =
      opts.activationAt !== undefined || opts.publishAfterAppend
        ? this.goal
        : undefined;
    const beforeSnapshot = previous ?? this.snapshot();
    if (previous) this.goal = this.snapshot();
    const beforeBrakes = {
      maxTurns: this.goal.maxTurns,
      maxTokens: this.goal.maxTokens,
      tokenBudget: this.goal.tokenBudget,
      maxDurationMs: this.goal.maxDurationMs,
      // maxBlockedTurns is a contract brake evaluated live by update_goal(blocked).
      maxBlockedTurns: this.goal.maxBlockedTurns,
    };

    try {
      fn(this.goal);
    } catch (error) {
      // Restore pre-callback snapshot on mutation failure to prevent
      // partially applied state changes from persisting across errors.
      this.goal = beforeSnapshot as GoalState;
      this.revision = beforeSnapshot.revision;
      throw error;
    }

    // Enforce mechanical brake contract: agent tools cannot modify safety ceilings mid-run.
    const agentSources: TransitionSource[] = [
      'update_goal',
      'propose_goal_change',
      'list_goals',
      'focus_goal',
    ];
    if (agentSources.includes(opts.source)) {
      if (
        this.goal.maxTurns !== beforeBrakes.maxTurns ||
        this.goal.maxTokens !== beforeBrakes.maxTokens ||
        this.goal.tokenBudget !== beforeBrakes.tokenBudget ||
        this.goal.maxDurationMs !== beforeBrakes.maxDurationMs ||
        this.goal.maxBlockedTurns !== beforeBrakes.maxBlockedTurns
      ) {
        this.goal.maxTurns = beforeBrakes.maxTurns;
        this.goal.maxTokens = beforeBrakes.maxTokens;
        this.goal.tokenBudget = beforeBrakes.tokenBudget;
        this.goal.maxDurationMs = beforeBrakes.maxDurationMs;
        this.goal.maxBlockedTurns = beforeBrakes.maxBlockedTurns;
        this.goal = beforeSnapshot as GoalState;
        this.revision = beforeSnapshot.revision;
        return {
          ok: false,
          error:
            'Brakes (turn/token/duration/blocked ceilings) are contract-tier and cannot be modified by agent mid-run.',
        };
      }
    }

    this.recordActivation(opts.activationAt);
    const semantic = !opts.skipRevision && this.goal.status !== 'complete';
    if (semantic) {
      this.revision++;
      this.goal.revision = this.revision;
    } else {
      this.advanceTracking();
    }
    this.goal.updatedAt = Date.now();

    // Non-semantic bookkeeping (skipRevision) is marked "tracking" so
    // user-facing views can filter it while keeping full ledger fidelity.
    this.goal.history.push({
      type: opts.historyType ?? (opts.skipRevision ? 'tracking' : 'mutation'),
      detail: opts.detail,
      timestamp: Date.now(),
    });
    if (this.goal.history.length > MAX_HISTORY_ENTRIES) {
      this.goal.history.splice(
        0,
        this.goal.history.length - MAX_HISTORY_ENTRIES,
      );
    }

    return this.commit(
      {
        source: opts.source,
        from: this.goal.status,
        to: this.goal.status,
        detail: opts.detail,
      },
      {...opts, previous, control: semantic && opts.source === 'slash-command'},
    );
  }

  // Snapshots may include work that has no WAL record. Order it under the
  // same lock as commits without canceling decisions on the semantic revision.
  private advanceTracking(): void {
    this.goal.trackingRevision = (this.goal.trackingRevision ?? 0) + 1;
  }

  /**
   * Update goal token usage. Serialized via mutex to prevent interleaving
   * with transition await windows, but does not increment revision since
   * usage represents external tracking data rather than semantic state.
   */
  async updateUsage(delta: UsageSnapshot): Promise<void> {
    return this.mutex.run(async () => {
      this.goal.usage = delta;
      this.advanceTracking();
      if (this.callbacks.onUsageUpdate) {
        try {
          await this.callbacks.onUsageUpdate(this.snapshot());
        } catch {
          // Usage broadcast failures are swallowed to maintain state machine resilience.
        }
      }
    });
  }

  /** Prepare a message baseline without invoking a display or persistence callback. */
  async prepareMessageUsage(
    input: MessageUsagePreparation,
    options: Pick<MutationOptions, 'guard'> = {},
  ): Promise<{ready: boolean; changed: boolean; migrationNotice?: string}> {
    return this.mutex.run(async () => {
      if (
        (options.guard && !options.guard(this.snapshot())) ||
        TERMINAL_STATUSES.has(this.goal.status)
      )
        return {ready: false, changed: false};
      const result = prepareMessageUsage(this.goal, input, USAGE_LIMITS);
      if (result.changed) this.advanceTracking();
      return {ready: true, ...result};
    });
  }

  /** Establish all fresh cumulative baselines before a multi-goal charge begins. */
  async prepareCumulativeUsage(
    batch: PendingSessionUsage,
    options: Pick<MutationOptions, 'guard'> = {},
  ): Promise<{ready: boolean; changed: boolean}> {
    return this.mutex.run(async () => {
      if (
        (options.guard && !options.guard(this.snapshot())) ||
        TERMINAL_STATUSES.has(this.goal.status)
      )
        return {ready: false, changed: false};
      const changed = this.goal.lastSessionUsage === null;
      if (changed) this.goal.lastSessionUsage = {...batch.baseline};
      const pending =
        USAGE_TOKEN_FIELDS.some(
          field => batch.observed[field] !== batch.baseline[field],
        ) ||
        batch.observed.cost !== batch.baseline.cost ||
        batch.observed.costKnown !== batch.baseline.costKnown;
      if (pending)
        this.goal.pendingSessionUsage = copyPendingSessionUsage(batch);
      if (changed || pending) this.advanceTracking();
      return {ready: true, changed: changed || pending};
    });
  }

  /** Charge a message and its replay markers atomically after checking ownership. */
  async updateMessageUsage(
    update: MessageUsageUpdate,
    options: Pick<MutationOptions, 'guard'> = {},
  ): Promise<boolean> {
    return this.mutex.run(async () => {
      if (options.guard && !options.guard(this.snapshot())) return false;
      if (TERMINAL_STATUSES.has(this.goal.status)) return false;
      const changed = applyMessageUsage(
        this.goal,
        update,
        MAX_HISTORY_ENTRIES,
        MAX_MESSAGE_IDS,
      );
      if (changed) this.advanceTracking();
      if (changed && this.callbacks.onUsageUpdate) {
        try {
          await this.callbacks.onUsageUpdate(this.snapshot());
        } catch {
          // A display failure cannot undo an admitted accounting update.
        }
      }
      return changed;
    });
  }

  /** Charge a cumulative reading and retain its watermark as one mutation. */
  async updateCumulativeUsage(
    observed: UsageSnapshot,
    previousSession: UsageSnapshot,
    options: Pick<MutationOptions, 'guard'> = {},
  ): Promise<{changed: boolean; migrationNotice?: string}> {
    return this.mutex.run(async () => {
      if (options.guard && !options.guard(this.snapshot()))
        return {changed: false};
      // Settlement may win after the caller's nonterminal filter but before
      // this queued update acquires the lock. Archived spend is then frozen.
      if (TERMINAL_STATUSES.has(this.goal.status)) return {changed: false};
      const result = applyCumulativeUsage(
        this.goal,
        observed,
        previousSession,
        USAGE_LIMITS,
      );
      if (!result.changed) return result;
      this.advanceTracking();
      if (this.callbacks.onUsageUpdate) {
        try {
          await this.callbacks.onUsageUpdate(this.snapshot());
        } catch {
          // A display failure cannot roll back authoritative usage accounting.
        }
      }
      return result;
    });
  }

  /**
   * Add a pending notice to the goal. Notices are injected into the next
   * continuation prompt and cleared after delivery.
   */
  async addNotice(
    kind: NoticeKind,
    message: string,
    options: Pick<MutationOptions, 'guard' | 'skipPersist'> = {},
  ): Promise<void> {
    await this.updateNotices(
      g => {
        g.pendingNotices.push({kind, message, timestamp: Date.now()});
        if (g.pendingNotices.length > MAX_PENDING_NOTICES) {
          g.pendingNotices.splice(
            0,
            g.pendingNotices.length - MAX_PENDING_NOTICES,
          );
        }
      },
      {
        source: 'idle-handler',
        detail: 'Added notice',
        skipRevision: true,
        skipPersist: options.skipPersist ?? true,
        guard: options.guard,
      },
    );
  }

  /**
   * Clear pending notices after delivery.
   */
  async clearNotices(): Promise<void> {
    await this.updateNotices(
      g => {
        g.pendingNotices = [];
      },
      {
        source: 'idle-handler',
        detail: 'Cleared notices',
        skipRevision: true,
        skipPersist: true,
      },
    );
  }

  /**
   * Record a claim/check/outcome triad in the claim ledger.
   */
  async recordClaim(
    claim: Omit<ClaimRecord, 'claimId' | 'timestamp'> & {
      claimId?: string;
      timestamp?: number;
    },
    options: Pick<MutationOptions, 'guard'> = {},
  ): Promise<TransitionResult> {
    const record: ClaimRecord = {
      claimId: claim.claimId ?? crypto.randomUUID(),
      timestamp: claim.timestamp ?? Date.now(),
      actor: claim.actor,
      claimedStatus: claim.claimedStatus,
      claimText: capBoundedText(claim.claimText, MAX_CLAIM_TEXT_LENGTH),
      check: {
        ...claim.check,
        target:
          claim.check.target !== undefined
            ? capBoundedText(claim.check.target, MAX_CLAIM_TARGET_LENGTH)
            : undefined,
        evidence: claim.check.evidence
          ? claim.check.evidence
              .slice(0, MAX_CLAIM_EVIDENCE_ITEMS)
              .map(e => capBoundedText(e, MAX_CLAIM_TEXT_LENGTH))
          : undefined,
      },
      outcome: {
        ...claim.outcome,
        detail: capBoundedText(claim.outcome.detail, MAX_CLAIM_TEXT_LENGTH),
      },
    };
    return this.mutate(
      g => {
        g.claims.push(record);
        if (g.claims.length > MAX_CLAIMS_ENTRIES) {
          g.claims.splice(0, g.claims.length - MAX_CLAIMS_ENTRIES);
        }
        g.lastClaim = record;
      },
      // Prefix is load-bearing: isSignalHistoryEntry matches on it for UI rendering.
      {
        source: 'update_goal',
        detail: `Recorded claim ${record.claimId}: ${claimQualityLabel(record.outcome.status)}`,
        guard: options.guard,
      },
    );
  }

  /**
   * Emit an evidence-cited retraction notice when prior pressure or verifier findings
   * are shown wrong or superseded.
   */
  async emitRetraction(notice: {
    originalEvidence: string[];
    retractionReason: string;
  }): Promise<void> {
    const formatted = buildRetractionNotice({
      goalId: this.goal.goalId,
      originalEvidence: notice.originalEvidence,
      retractionReason: notice.retractionReason,
      timestamp: Date.now(),
    });
    await this.updateNotices(
      g => {
        g.pendingNotices.push({
          kind: 'retraction',
          message: formatted,
          timestamp: Date.now(),
        });
        if (g.pendingNotices.length > MAX_PENDING_NOTICES) {
          g.pendingNotices.splice(
            0,
            g.pendingNotices.length - MAX_PENDING_NOTICES,
          );
        }
      },
      {
        source: 'retraction',
        detail: notice.retractionReason,
        historyType: 'retraction',
      },
    );
  }

  /**
   * Pause the elapsed-time clock. Sets pausedAt if not already set.
   * Does not increment the revision (bookkeeping only).
   */
  pauseClock(): void {
    if (!this.goal.pausedAt) this.goal.pausedAt = Date.now();
  }

  /**
   * Record the stop timestamp. Restamped on every stop to indicate when
   * the plugin last stopped the goal or made a claim.
   */
  markStopped(): void {
    this.goal.stoppedAt = Date.now();
  }

  /**
   * Resume the elapsed-time clock. Shifts startedAt forward by the
   * paused duration so paused intervals are not counted against the goal.
   */
  resumeClock(): void {
    resumeClockInPlace(this.goal);
  }

  async rememberMessageID(messageID: string): Promise<void> {
    await this.mutex.run(async () => {
      this.goal.messageIDs.add(messageID);
      while (this.goal.messageIDs.size > MAX_MESSAGE_IDS) {
        const first = this.goal.messageIDs.values().next().value;
        if (first) this.goal.messageIDs.delete(first);
      }
    });
  }

  /**
   * Check if the goal is budget-limited (terminal). A "paused" wire status
   * with budgetLimitReported set remains terminal if user intervention occurred
   * during the finalizing window.
   */
  isBudgetLimited(): boolean {
    return (
      this.goal.status === 'budgetLimited' || this.goal.budgetLimitReported
    );
  }

  isTerminal(): boolean {
    return TERMINAL_STATUSES.has(this.goal.status);
  }
}

/**
 * Resume the elapsed-time clock in place: folds the paused interval into
 * startedAt, clears pausedAt, and resets the stall window via lastProgressAt.
 */
export function resumeClockInPlace(goal: {
  startedAt: number;
  pausedAt: number;
  lastProgressAt?: number;
  stoppedAt?: number;
}): void {
  if (goal.pausedAt) {
    goal.startedAt += Math.max(0, Date.now() - goal.pausedAt);
    goal.pausedAt = 0;
  }
  if (goal.stoppedAt !== undefined) goal.stoppedAt = 0;
  goal.lastProgressAt = Date.now();
}

/**
 * Create a new goal state initialized with default thresholds and bookkeeping.
 */
export function createGoalState(
  sessionID: string,
  condition: string,
  options: {
    goalId?: string;
    runId?: string;
    maxTokens?: number;
    maxTurns?: number;
    maxDurationMs?: number;
    minDelayMs?: number;
    noProgressTokenThreshold?: number;
    noProgressTurnsBeforePause?: number;
    noToolCallTurnsBeforePause?: number;
    tokenBudget?: number | null;
    successCriteria?: string;
    constraints?: string;
    artifactPointers?: string[];
    mode?: GoalMode;
    queued?: boolean;
    maxRecoveryTurns?: number;
    maxUnchangedResults?: number;
    maxBlockedTurns?: number;
    languageTriage?: boolean;
    kickoffAdmissionPending?: boolean;
    userCommandStartedAt?: number;
  } = {},
): GoalState {
  const now = Date.now();
  return {
    goalId: options.goalId ?? crypto.randomUUID(),
    runId: options.runId ?? crypto.randomUUID(),
    revision: 0,
    condition,
    successCriteria: options.successCriteria ?? '',
    constraints: options.constraints ?? '',
    artifactPointers: options.artifactPointers
      ? [...options.artifactPointers]
      : [],
    pendingProposal: null,
    mode: options.mode ?? 'normal',
    sessionID,
    tokenBudget: options.tokenBudget ?? null,
    maxTokens: options.maxTokens ?? 0,
    maxTurns: options.maxTurns ?? 0,
    maxDurationMs: options.maxDurationMs ?? 1800000,
    minDelayMs: options.minDelayMs ?? 1500,
    noProgressTokenThreshold: options.noProgressTokenThreshold ?? 50,
    noProgressTurnsBeforePause: options.noProgressTurnsBeforePause ?? 3,
    noToolCallTurnsBeforePause: options.noToolCallTurnsBeforePause ?? 3,
    turnCount: 0,
    totalTokens: 0,
    compactionBaselineTokens: 0,
    usage: {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      costKnown: false,
    },
    lastSessionUsage: null,
    createdAt: now,
    userCommandStartedAt: options.userCommandStartedAt,
    updatedAt: now,
    startedAt: now,
    pausedAt: options.queued ? now : 0,
    stoppedAt: 0,
    finishedAt: null,
    status: options.queued ? 'paused' : 'active',
    stopReason: options.queued ? 'queued' : '',
    blockedReason: '',
    finalizing: false,
    budgetLimitReported: false,
    budgetWrapupSent: false,
    objectiveUpdatedPending: false,
    noProgressTurns: 0,
    noToolCallTurns: 0,
    promptFailures: 0,
    recoveryTurns: 0,
    maxRecoveryTurns: options.maxRecoveryTurns ?? 12,
    unchangedResults: 0,
    attestationFaults: 0,
    maxUnchangedResults: options.maxUnchangedResults ?? 3,
    lastCandidate: null,
    lastFingerprint: null,
    blockedTurns: 0,
    maxBlockedTurns: options.maxBlockedTurns ?? 3,
    blockedAssertedThisTurn: false,
    languageTriage: options.languageTriage ?? true,
    lastStatus: 'Goal set.',
    kickoffAdmissionPending: options.kickoffAdmissionPending ?? false,
    lastAssistantText: '',
    lastAssistantMessageID: '',
    lastCountedProgressMessageID: '',
    stalledTurnCounted: false,
    lastNoToolCallMessageID: '',
    lastContinueAt: 0,
    lastProgressAt: 0,
    continuationClaim: null,
    pendingNotices: [],
    history: options.queued
      ? [
          {
            type: 'paused',
            detail: 'Queued behind earlier goals in the sequence.',
            timestamp: now,
          },
        ]
      : [],
    lastCheckpoint: null,
    checkpoints: [],
    claims: [],
    lastClaim: null,
    messageIDs: new Set(),
    messageUsage: new Map(),
    executionContext: null,
  };
}
