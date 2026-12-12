/**
 * Multi-goal session state and runtime isolation.
 *
 * Provides `SessionStateManager` to coordinate mutable runtime state across multiple
 * goals per session (focused and backgrounded), result archives, ordered sequences,
 * and WAL-write coordination. Operates on a `RuntimeState` snapshot plus persistence
 * callbacks provided by the composition root.
 */

import type {
  CommitTransition,
  FocusResult,
  GoalState,
  TransitionSource,
} from './state-machine.ts';
import {
  awaitsPromotion,
  carriesRecoveryIntent,
  savedIntentRevision,
} from './goal-types.ts';
import {recoverBackgroundNotice} from './background-pause.ts';
import {GoalStateMachine} from './state-machine.ts';
import {
  type GoalResult,
  type PersistedState,
  type SerializedPendingIntent,
  serializeGoal,
  serializePendingIntent,
  type SettlementReceipt,
  type WalTransition,
} from './persistence.ts';
import {
  appendWalEntry,
  createAbortedEntry,
  createCommittedEntry,
  peekWalSeq,
  readWalEntries,
  rotateLedgerIfNeeded,
} from './persistence-wal.ts';
import type {GoalBroadcaster} from './tui-state.ts';
import {ensureSessionDir, sessionStatePaths} from './session-paths.ts';
import type {CreateGoalOptions} from './tools.ts';
import {
  autoPromoteOwned,
  clearSessionOwned,
  createGoalOwned,
  focusGoalOwned,
  removeGoalOwned,
  replaceGoalsOwned,
} from './session-lifecycle.ts';
import type {
  LedgerTransition,
  SessionLifecycleHost,
} from './session-lifecycle-types.ts';
import type {
  DefaultGoalOptions,
  RuntimeState,
  KickoffHistoryCommit,
} from './session-runtime.ts';

const MAX_ARCHIVED_PER_SESSION = 10;

/** Shared empty fence to avoid allocations on `??` fallback lookups. */
const EMPTY_FENCE: ReadonlySet<string> = new Set<string>();

// Re-exported so external callers can resolve runtime types and defaults from a single entry point.
export {
  createRuntimeState,
  runtimeStorage,
  DEFAULT_GOAL_OPTIONS,
} from './session-runtime.ts';
export type {RuntimeState, DefaultGoalOptions} from './session-runtime.ts';

export class SessionStateManager implements SessionLifecycleHost {
  runtime: RuntimeState;
  persistedState: PersistedState;
  persistFn: (
    sessionID: string,
    confirmation?: KickoffHistoryCommit,
  ) => Promise<boolean>;

  /**
   * Establishes write permissions for a session by seeding its sequence counter
   * from its ledger and acquiring its lease before any writes occur. A host skipping
   * this step risks reusing sequences already recorded in history.
   */
  prepareSession: (sessionID: string) => Promise<boolean>;

  /**
   * Root directory containing session goal state. Resolved per write from the root
   * and the goal's session ID to maintain isolated per-session ledgers.
   */
  stateRoot: string;

  /**
   * Indicates whether persistence is enabled. When false, prevents directory
   * creation side effects during path resolution.
   */
  persistEnabled: boolean;
  ledgerMaxBytes: number;
  ledgerRetentionFiles: number;
  maxArchived: number;
  resultRetentionMs: number;
  defaultOpts: Required<DefaultGoalOptions>;
  logError: (message: string, error?: unknown) => Promise<void>;
  pendingWalWrite: Promise<void> | null = null;
  pendingCreateIds = new Set<string>();

  /**
   * Invalidation fence per session. Goal IDs invalidated by clear or remove while
   * a serialized WAL operation is queued are tracked here so they do not commit
   * after leaving the runtime (which would risk resurrecting them during recovery).
   * Keyed by session because the goal is already removed from live machines by
   * the time the fence is consulted.
   */
  invalidatedBySession = new Map<string, Set<string>>();

  /** Invalidation tombstones that must survive WAL rotation until their snapshot fence is durable. */
  pendingInvalidationCheckpoints = new Set<string>();

  /** Tracks sessions currently being cleared to prevent new goals from being created concurrently. */
  clearingSessions = new Set<string>();

  /**
   * Serializes lifecycle operations (focus, remove, clear, promote) per session
   * to prevent concurrent index mutations across asynchronous boundaries.
   */
  sessionLifecycleLocks = new Map<string, Promise<void>>();

  /** Broadcaster for publishing goal lifecycle transitions to the TUI companion. Null in server-only mode. */
  broadcaster: GoalBroadcaster | null = null;

  /**
   * In-memory settlement receipts across all sessions.
   *
   * Maintained here rather than directly on `persistedState` because persisted
   * files store only their own session's projected receipts to prevent unbounded
   * cross-session data growth across restarts.
   */
  settlementReceipts: SettlementReceipt[] = [];

  constructor(
    runtime: RuntimeState,
    persistFn: (
      sessionID: string,
      confirmation?: KickoffHistoryCommit,
    ) => Promise<boolean>,
    stateRoot: string,
    initialState: PersistedState | undefined,
    initialInvalidatedBySession: ReadonlyMap<string, readonly string[]>,
    prepareSession: (sessionID: string) => Promise<boolean>,
    ledgerMaxBytes: number | undefined,
    ledgerRetentionFiles: number | undefined,
    maxStoredResults: number | undefined,
    resultRetentionMs: number | undefined,
    defaultOpts: Required<DefaultGoalOptions>,
    logError: (message: string, error?: unknown) => Promise<void>,
  ) {
    this.runtime = runtime;
    this.persistFn = (id, confirmation) =>
      this.checkpoint(persistFn, id, confirmation);
    this.stateRoot = stateRoot;
    this.persistEnabled = stateRoot.length > 0;
    this.prepareSession = prepareSession;
    this.persistedState = initialState ?? {
      version: 1,
      goals: [],
      results: [],
      sessionOrdered: [],
      invalidatedGoalIds: [],
    };
    // Restore per-session invalidation fences from initial state.
    for (const [sessionID, ids] of initialInvalidatedBySession) {
      this.invalidatedBySession.set(sessionID, new Set(ids));
    }
    this.settlementReceipts = [...(initialState?.settlementReceipts ?? [])];
    for (const {sessionID, inputID} of initialState?.unconfirmedKickoffInputs ??
      []) {
      let ids = runtime.unconfirmedKickoffInputs.get(sessionID);
      if (!ids)
        runtime.unconfirmedKickoffInputs.set(sessionID, (ids = new Set()));
      ids.add(inputID);
    }
    // Seed live focus pointers from persisted state so focus survives restarts.
    for (const entry of this.persistedState.focusedGoalIds ?? []) {
      this.runtime.focusedGoalId.set(entry.sessionID, entry.goalId);
    }
    this.ledgerMaxBytes = ledgerMaxBytes ?? 2 * 1024 * 1024;
    this.ledgerRetentionFiles = ledgerRetentionFiles ?? 3;
    this.maxArchived = maxStoredResults ?? MAX_ARCHIVED_PER_SESSION;
    this.resultRetentionMs = resultRetentionMs ?? 604800000;
    this.defaultOpts = defaultOpts;
    this.logError = logError;
  }

  /**
   * Sets the TUI broadcaster for publishing goal lifecycle transitions.
   * Passing null disables broadcasting (server-only mode).
   */
  setBroadcaster(broadcaster: GoalBroadcaster | null): void {
    this.broadcaster = broadcaster;
  }

  /**
   * Composes WAL persistence with optional TUI broadcasting.
   * Broadcast events fire only after persistence succeeds to ensure TUI errors
   * or latency cannot interrupt the persistence chain.
   */
  createOnCommit(): (
    snapshot: Readonly<GoalState>,
    transition: CommitTransition,
    publish?: () => void,
  ) => Promise<void> {
    const broadcaster = this.broadcaster;
    return async (snapshot, transition, publish) => {
      const apply = () => {
        publish?.();
        const key = `${snapshot.sessionID}:${snapshot.goalId}`;
        const intent = this.runtime.pendingIntents.get(key);
        if (!intent || intent.revision >= snapshot.revision) return;
        if (
          intent.revision === snapshot.revision - 1 &&
          intent.runId === snapshot.runId &&
          carriesRecoveryIntent(
            transition.source,
            transition.previousStopReason,
            snapshot,
          )
        ) {
          this.runtime.pendingIntents.set(key, {
            ...intent,
            revision: snapshot.revision,
          });
        } else this.runtime.pendingIntents.delete(key);
      };
      // Publish the claim alongside the state, including immediate stops.
      if (!publish) apply();
      // Keep the local recovery pause and matching intent while a foreign
      // lease prevents this host from publishing or driving the session.
      if (
        transition.source === 'recovery' &&
        this.runtime.canDriveSession?.(snapshot.sessionID) === false
      )
        return;
      await this.chainWalWrite(
        snapshot,
        transition,
        publish ? apply : undefined,
      );
      await this.persistFn(snapshot.sessionID);
      if (
        !this.invalidatedBySession.get(snapshot.sessionID)?.has(snapshot.goalId)
      )
        await broadcaster?.onCommit(snapshot, transition);
    };
  }

  /**
   * Creates the state machine callback for streaming usage updates to the TUI.
   * Returns undefined when running without a broadcaster.
   */
  createOnUsageUpdate():
    ((snapshot: Readonly<GoalState>) => Promise<void>) | undefined {
    if (!this.broadcaster) return undefined;
    const broadcaster = this.broadcaster;
    return async snapshot => {
      await broadcaster.emitUsage(snapshot);
    };
  }

  async withSessionLifecycle<T>(
    sessionID: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.sessionLifecycleLocks.get(sessionID) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    this.sessionLifecycleLocks.set(sessionID, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.sessionLifecycleLocks.get(sessionID) === current) {
        this.sessionLifecycleLocks.delete(sessionID);
      }
    }
  }

  getMachine(sessionID: string): GoalStateMachine | null {
    const goals = this.runtime.sessionGoals.get(sessionID);
    if (!goals || goals.length === 0) return null;
    const focusedId = this.runtime.focusedGoalId.get(sessionID);
    if (focusedId) {
      const focused = goals.find(m => m.state.goalId === focusedId);
      if (focused) return focused;
    }
    return goals[goals.length - 1];
  }

  /**
   * Records an invalidation fence for a removed goal within its owning session.
   * Fences outlive the goal in memory to guard against stale snapshot rehydration.
   */
  addInvalidation(sessionID: string, goalId: string): void {
    let fence = this.invalidatedBySession.get(sessionID);
    if (!fence) {
      fence = new Set<string>();
      this.invalidatedBySession.set(sessionID, fence);
    }
    fence.add(goalId);
  }

  /**
   * Returns the session's machines in creation order, with replacements in
   * ordered sessions retaining the replaced step's position.
   * Multi-goal workflows execute across all live machines; focus is a UX/dashboard
   * emphasis rather than an execution gate.
   */
  listMachines(sessionID: string): GoalStateMachine[] {
    return [...(this.runtime.sessionGoals.get(sessionID) ?? [])];
  }

  getFocusedGoalId(sessionID: string): string | null {
    return this.runtime.focusedGoalId.get(sessionID) ?? null;
  }

  listActiveGoals(sessionID: string): GoalState[] {
    const goals = this.runtime.sessionGoals.get(sessionID);
    if (!goals) return [];
    return goals.map(m => m.snapshot());
  }

  listArchivedResults(sessionID: string): GoalResult[] {
    const archive = this.runtime.sessionArchive.get(sessionID);
    if (!archive) return [];
    const now = Date.now();
    return archive.filter(r => now - r.finishedAt < this.resultRetentionMs);
  }

  createGoal(
    sessionID: string,
    objective: string,
    options: CreateGoalOptions,
  ): GoalStateMachine {
    if (this.clearingSessions.has(sessionID)) {
      throw new Error(`session ${sessionID} is being cleared`);
    }
    if (this.sessionLifecycleLocks.has(sessionID)) {
      throw new Error(
        `session ${sessionID} has a lifecycle operation in progress`,
      );
    }
    return this.createGoalOwned(sessionID, objective, options);
  }

  /**
   * Replaces the focused goal with a new goal under the lifecycle lock.
   */
  async replaceGoals(
    sessionID: string,
    objective: string,
    options: CreateGoalOptions,
  ): Promise<GoalStateMachine> {
    return replaceGoalsOwned(this, sessionID, objective, options);
  }

  async removeGoal(
    sessionID: string,
    goalId: string,
    caller: TransitionSource = 'slash-command',
  ): Promise<void> {
    return this.withSessionLifecycle(sessionID, () =>
      this.removeGoalOwned(sessionID, goalId, caller),
    );
  }

  /**
   * Focuses a target goal. Per the focus contract, this updates only the pointer
   * and lastStatus; it does not pause, activate, or alter turn counters and recovery states.
   */
  async focusGoal(sessionID: string, goalId: string): Promise<FocusResult> {
    return this.withSessionLifecycle(sessionID, () =>
      this.focusGoalOwned(sessionID, goalId),
    );
  }

  /**
   * Clears a session and records durable removal tombstones. Callers should
   * await this method; clearSessionQueued is provided for fire-and-forget hook contexts.
   */
  async clearSession(sessionID: string): Promise<void> {
    if (this.clearingSessions.has(sessionID)) {
      throw new Error(`session ${sessionID} is already being cleared`);
    }
    // Immediately block new goal creation even while waiting for queued lifecycle locks.
    this.clearingSessions.add(sessionID);
    return this.withSessionLifecycle(sessionID, async () => {
      try {
        await this.clearSessionOwned(sessionID);
      } finally {
        this.clearingSessions.delete(sessionID);
      }
    });
  }

  /** A bare clear already removed its single target. Finish housekeeping
   * only if no subsequent creation has taken ownership of the session. */
  async clearEmptySession(sessionID: string): Promise<void> {
    return this.withSessionLifecycle(sessionID, async () => {
      if (this.runtime.sessionGoals.get(sessionID)?.length) return;
      await this.clearSessionOwned(sessionID);
    });
  }

  /** Best-effort synchronous session clear for non-async hook callers. */
  clearSessionQueued(sessionID: string): void {
    void this.clearSession(sessionID).catch(error => {
      void this.logError('Failed to persist clear-session tombstone', error);
    });
  }

  addOrderedSession(sessionID: string): void {
    this.runtime.sessionOrdered.add(sessionID);
    if (!this.persistedState.sessionOrdered.includes(sessionID)) {
      this.persistedState.sessionOrdered.push(sessionID);
    }
  }

  isOrdered(sessionID: string): boolean {
    return this.runtime.sessionOrdered.has(sessionID);
  }

  /**
   * Seeds in-memory ordered session flags from startup state. Persisted projections
   * remain partitioned per session file.
   */
  setOrdered(sessions: string[]): void {
    this.runtime.sessionOrdered = new Set(sessions);
  }

  async autoPromote(
    sessionID: string,
    predecessor: GoalStateMachine,
  ): Promise<GoalStateMachine | null> {
    return this.withSessionLifecycle(sessionID, () =>
      autoPromoteOwned(this, sessionID, predecessor),
    );
  }

  /** Settle and park a single session so a failed write can be fenced locally. */
  async recoverSession(sessionID: string): Promise<void> {
    if (this.runtime.canDriveSession?.(sessionID) !== false)
      await this.recoverSettlements(sessionID);

    // Read the post-settlement machines. Promotion can have published an
    // active successor in place of a queued snapshot from initial hydration.
    for (const machine of this.listMachines(sessionID)) {
      if (this.runtime.canDriveSession?.(sessionID) !== false)
        await recoverBackgroundNotice(machine);
      const goal = machine.state;
      if (
        goal.status === 'active' ||
        (goal.status === 'paused' && goal.stopReason === 'recovery')
      )
        this.runtime.recoveryPendingSessions.add(sessionID);
      // An existing recovery pause keeps its pending intent's revision.
      if (
        goal.status !== 'active' &&
        !goal.finalizing &&
        !goal.continuationClaim
      )
        continue;
      await machine.mutate(
        g => {
          if (g.status === 'active') {
            g.status = 'paused';
            g.pausedAt = Date.now();
            g.stopReason = 'recovery';
            g.lastStatus = 'Recovered after restart (paused).';
          }
          g.finalizing = false;
          g.continuationClaim = null;
        },
        {source: 'recovery', detail: 'Loaded from persisted state'},
      );
    }
  }

  async recoverSettlements(sessionID: string): Promise<void> {
    const goals = this.listMachines(sessionID);
    const complete = goals.filter(m => m.state.status === 'complete');
    const first = goals.findIndex(m => !m.isTerminal());
    const previous = goals[first - 1];
    const promote =
      this.isOrdered(sessionID) &&
      awaitsPromotion(previous?.state, goals[first]?.state);
    if (promote || complete.length) {
      // A committed WAL record can precede the snapshot. Apply the same
      // checkpoint requirement as uninterrupted settlement.
      if (!(await this.persist(sessionID)))
        throw new Error('Failed to checkpoint settlement during recovery');
      if (promote) await this.autoPromote(sessionID, previous);
      for (const machine of complete) {
        const id = machine.state.goalId;
        await this.removeGoal(sessionID, id, 'recovery');
        await this.completeSettlement(id);
      }
    }
    for (const receipt of this.getUnconvergedSettlements()) {
      if (
        receipt.sessionID === sessionID &&
        this.runtime.sessionArchive
          .get(sessionID)
          ?.some(
            result =>
              result.goalId === receipt.goalId && result.state === 'achieved',
          )
      )
        await this.completeSettlement(receipt.goalId);
    }
  }

  /**
   * Persists an intent receipt prior to terminal settlement execution.
   * If the process terminates midway, recovery uses this receipt to reconcile
   * partially settled state.
   */
  async beginSettlement(receipt: SettlementReceipt): Promise<void> {
    this.settlementReceipts.push(receipt);
    this.settlementReceipts = this.settlementReceipts.slice(-256);
    await this.persist(receipt.sessionID);
  }

  /** Marks a settlement as fully converged after goal archival and removal. */
  async completeSettlement(goalId: string): Promise<void> {
    const idx = this.settlementReceipts.findIndex(
      r => r.goalId === goalId && r.completedAt === undefined,
    );
    if (idx < 0) return;
    const completed = this.settlementReceipts[idx]!;
    this.settlementReceipts[idx] = {...completed, completedAt: Date.now()};
    // Lookup session ID directly from receipt since the goal has already been removed from runtime.
    await this.persist(completed.sessionID);
  }

  /** Returns settlement receipts that began but have not yet completed convergence. */
  getUnconvergedSettlements(): SettlementReceipt[] {
    return this.settlementReceipts.filter(r => r.completedAt === undefined);
  }

  /**
   * Projects and returns persisted state for a specific session.
   *
   * Scoping by session ID prevents state cross-contamination between session files.
   */
  getPersistedState(sessionID: string): PersistedState {
    const machines = this.runtime.sessionGoals.get(sessionID) ?? [];
    const focused = this.runtime.focusedGoalId.get(sessionID);
    const ordered = this.runtime.sessionOrdered.has(sessionID);
    const liveGoals: typeof this.persistedState.goals = [];
    for (const machine of machines) {
      // Defer checkpointing until create WAL commit succeeds to prevent crash resurrection of snapshot-only goals.
      if (this.pendingCreateIds.has(machine.state.goalId)) continue;
      liveGoals.push(serializeGoal(machine.snapshot()));
    }
    this.persistedState.goals = liveGoals;

    this.persistedState.focusedGoalIds =
      focused && liveGoals.some(g => g.goalId === focused)
        ? [{sessionID, goalId: focused}]
        : [];
    this.persistedState.invalidatedGoalIds = [
      ...(this.invalidatedBySession.get(sessionID) ?? []),
    ];
    this.persistedState.sessionOrdered = ordered ? [sessionID] : [];
    this.persistedState.settlementReceipts = this.settlementReceipts
      .filter(receipt => receipt.sessionID === sessionID)
      .slice(-256);

    const results: GoalResult[] = [];
    const now = Date.now();
    for (const result of this.runtime.sessionArchive.get(sessionID) ?? []) {
      if (now - result.finishedAt < this.resultRetentionMs) {
        results.push(result);
      }
    }
    this.persistedState.results = results;

    // Persist pending intents for live, non-terminal, un-fenced goals so terminal convergence survives restarts.
    const liveById = new Map<
      string,
      {
        sessionID: string;
        machine: import('./state-machine.ts').GoalStateMachine;
      }
    >();
    for (const machine of machines) {
      liveById.set(machine.state.goalId, {sessionID, machine});
    }
    const persistedIntents: SerializedPendingIntent[] = [];
    for (const [key, intent] of this.runtime.pendingIntents) {
      if (persistedIntents.length >= 2000) break;
      if (this.pendingCreateIds.has(intent.goalId)) continue;
      if (
        (this.invalidatedBySession.get(sessionID) ?? EMPTY_FENCE).has(
          intent.goalId,
        )
      )
        continue;
      const entry = liveById.get(intent.goalId);
      if (!entry || entry.machine.isTerminal()) continue;
      const colon = key.indexOf(':');
      const keySessionID = colon >= 0 ? key.slice(0, colon) : '';
      const keyGoalId = colon >= 0 ? key.slice(colon + 1) : key;
      if (!keySessionID || keyGoalId !== intent.goalId) continue;
      if (entry.sessionID !== keySessionID) continue;
      if (entry.machine.state.sessionID !== keySessionID) continue;
      const goal = entry.machine.state;
      if (intent.revision !== goal.revision || intent.runId !== goal.runId)
        continue;
      persistedIntents.push(
        serializePendingIntent(keySessionID, {
          ...intent,
          revision: savedIntentRevision(goal),
        }),
      );
    }
    this.persistedState.pendingIntents = persistedIntents;
    this.persistedState.unconfirmedKickoffInputs = [
      ...(this.runtime.unconfirmedKickoffInputs.get(sessionID) ?? []),
    ].map(inputID => ({sessionID, inputID}));
    this.persistedState.kickoffInputHistoryKnown =
      this.runtime.kickoffInputHistoryKnownSessions.has(sessionID);
    return this.persistedState;
  }

  setPersistedState(state: PersistedState): void {
    this.persistedState = state;
  }

  /** Checkpoints only after pending lifecycle commits can enter the projection. */
  async persist(
    sessionID: string,
    confirmation?: KickoffHistoryCommit,
  ): Promise<boolean> {
    // Creation is synchronous in memory but queued in the WAL. Projecting before
    // that commit omits pendingCreateIds and can leave a successfully added goal
    // absent from the snapshot indefinitely. Internal commit/rollback callbacks
    // use persistFn directly, so this public barrier cannot wait on itself.
    await this.drainWalWrites();
    return this.persistFn(sessionID, confirmation);
  }

  /**
   * Rotation may discard the only copy of an uncheckpointed transition,
   * including a notice at the same goal revision. Only rotate a ledger that
   * stayed unchanged through a successful snapshot. Serialize rotation with
   * later appends and avoid waiting on an enclosing rollback or clear.
   */
  private async checkpoint(
    save: SessionStateManager['persistFn'],
    id: string,
    confirmation?: KickoffHistoryCommit,
  ): Promise<boolean> {
    if (
      !this.persistEnabled ||
      this.ledgerMaxBytes <= 0 ||
      this.pendingWalWrite
    )
      return save(id, confirmation);
    const path = sessionStatePaths(this.stateRoot, id).ledgerPath;
    const sequence = peekWalSeq(path);
    const saved = await save(id, confirmation);
    if (
      !saved ||
      !sequence ||
      this.pendingWalWrite ||
      peekWalSeq(path) !== sequence
    )
      return saved;
    await this.enqueueWalWrite(() =>
      rotateLedgerIfNeeded(
        path,
        this.ledgerMaxBytes,
        this.ledgerRetentionFiles,
      ).catch(error =>
        this.logError('WAL rotation failed after checkpoint', error),
      ),
    );
    return true;
  }

  /** Order all appends, rollbacks and rotations. Only the operation's owner
   * receives its error. A later writer waits for settlement, even if it writes
   * a different session whose ledger is healthy. */
  enqueueWalWrite(write: () => Promise<void>): Promise<void> {
    const result = (this.pendingWalWrite ?? Promise.resolve()).then(write);
    const finish = () => {
      if (this.pendingWalWrite === tail) this.pendingWalWrite = null;
    };
    const tail = result.then(finish, finish);
    this.pendingWalWrite = tail;
    return result;
  }

  chainWalWrite(
    snapshot: GoalState,
    transition: CommitTransition,
    publish?: () => void,
  ): Promise<void> {
    return this.enqueueWalWrite(async () => {
      // A chat stop targets both sides of a pending replacement. By the time
      // the writer reaches this record, one side may already be retired.
      if (
        transition.source === 'chat-message' &&
        this.invalidatedBySession.get(snapshot.sessionID)?.has(snapshot.goalId)
      )
        return;
      try {
        await this.writeWalEntry(snapshot, 'committed', transition);
      } catch (error) {
        // A late failure can leave a complete record on disk. While
        // this writer owns the queue, reconcile only its exact last record.
        if (!publish) throw error;
        const path = sessionStatePaths(
          this.stateRoot,
          snapshot.sessionID,
        ).ledgerPath;
        const last = (await readWalEntries(path, 0)).at(-1);
        if (
          !last ||
          last.seq !== peekWalSeq(path) ||
          last.phase !== 'committed' ||
          last.removed ||
          last.transition.source !== transition.source ||
          JSON.stringify(last.snapshot) !==
            JSON.stringify(serializeGoal(snapshot))
        )
          throw error;
      }
      publish?.();
    });
  }

  async drainWalWrites(): Promise<void> {
    while (this.pendingWalWrite) await this.pendingWalWrite;
  }

  async writeWalEntry(
    snapshot: GoalState,
    phase: 'committed' | 'aborted',
    transition: LedgerTransition,
    removed?: boolean,
  ): Promise<void> {
    if (!this.persistEnabled) return;
    // Abort if the session lease cannot be acquired to avoid conflicting ledger writes across processes.
    if (!(await this.prepareSession(snapshot.sessionID)))
      throw new Error('NOT SAVED — this host does not own the session file.');

    const ledgerPath = sessionStatePaths(
      this.stateRoot,
      snapshot.sessionID,
    ).ledgerPath;
    await ensureSessionDir(this.stateRoot, snapshot.sessionID);
    if (
      (this.invalidatedBySession.get(snapshot.sessionID) ?? EMPTY_FENCE).has(
        snapshot.goalId,
      ) &&
      !removed &&
      !this.pendingCreateIds.has(snapshot.goalId)
    ) {
      throw new Error(
        `goal ${snapshot.goalId} was invalidated by session clear or removal`,
      );
    }
    const walTransition: WalTransition = {
      source: transition.source,
      goalId: snapshot.goalId,
      beforeGoalId: transition.beforeGoalId,
      creation: transition.creation,
      fromStatus: transition.from,
      toStatus: transition.to,
      stopReason: snapshot.stopReason,
      blockedReason: snapshot.blockedReason,
      detail: transition.detail,
    };
    const entry =
      phase === 'committed'
        ? createCommittedEntry(snapshot, walTransition, ledgerPath, removed)
        : createAbortedEntry(snapshot, walTransition, ledgerPath);
    try {
      await appendWalEntry(ledgerPath, entry);
    } catch (error) {
      await this.logError('WAL write failed', error);
      throw error;
    }
  }

  private createGoalOwned(
    sessionID: string,
    objective: string,
    options: CreateGoalOptions,
  ): GoalStateMachine {
    return createGoalOwned(this, sessionID, objective, options);
  }

  private async removeGoalOwned(
    sessionID: string,
    goalId: string,
    caller: TransitionSource,
  ): Promise<void> {
    return removeGoalOwned(this, sessionID, goalId, caller);
  }

  private async focusGoalOwned(
    sessionID: string,
    goalId: string,
  ): Promise<FocusResult> {
    return focusGoalOwned(this, sessionID, goalId);
  }

  private async clearSessionOwned(sessionID: string): Promise<void> {
    return clearSessionOwned(this, sessionID);
  }
}
