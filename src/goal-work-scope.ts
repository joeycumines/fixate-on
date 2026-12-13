import {TERMINAL_STATUSES} from './goal-types.ts';
import type {
  GoalState,
  GoalStateMachine,
  GoalStatus,
  MutationOptions,
  TransitionOptions,
  TransitionResult,
} from './state-machine.ts';

/** Structural host capabilities keep goal work independent of hook adapters. */
export interface GoalWorkSession {
  persist(): Promise<boolean>;
  withLifecycle?: <T>(operation: () => Promise<T>) => Promise<T>;
  listMachines?: () => GoalStateMachine[];
  getMachine?: () => GoalStateMachine | null | undefined;
}

export interface GoalWorkDeps {
  idleGuard?: () => boolean;
  runtime?: {
    disposed: boolean;
    pendingReplacements?: ReadonlyMap<
      string,
      {targets: readonly GoalStateMachine[]}
    >;
    canDriveSession?: (sessionID: string) => boolean;
  };
}

/**
 * A decision owns the revision it observed and the revisions it commits. An
 * awaited host call or persistence callback may yield to a newer human turn;
 * guards run under the state lock so that command wins before any later write.
 * Usage updates do not advance the semantic revision and remain attributable.
 */
export function createGoalWorkScope(
  sessionID: string,
  session: GoalWorkSession,
  machine: GoalStateMachine,
  deps: GoalWorkDeps,
) {
  const observed = machine.snapshot();
  let revision = observed.revision;
  let status = observed.status;
  let controlEpoch = machine.currentControlEpoch;
  // A staged replacement can still fail. Block new submissions, but keep
  // accounting and terminal receipts with the committed machine until removal.
  const retiring = () =>
    deps.runtime?.pendingReplacements
      ?.get(sessionID)
      ?.targets.includes(machine);
  const ownsMachine = () =>
    !deps.runtime?.disposed &&
    deps.runtime?.canDriveSession?.(sessionID) !== false &&
    (session.listMachines
      ? session.listMachines().includes(machine)
      : !session.getMachine || session.getMachine() === machine);
  const ownsRevision = (goal: Readonly<GoalState>) =>
    ownsMachine() &&
    goal.runId === observed.runId &&
    goal.status === status &&
    goal.revision === revision;
  const current = (goal: Readonly<GoalState> = machine.snapshot()) =>
    !retiring() &&
    ownsRevision(goal) &&
    deps.idleGuard?.() !== false &&
    machine.currentControlEpoch === controlEpoch;

  // A new turn cancels admission, including any final prompt. It cannot
  // undo a terminal transition this scope has already committed. Finish
  // its receipt and queue only while the exact result still belongs to us.
  const canFinish = () =>
    status !== observed.status && TERMINAL_STATUSES.has(status)
      ? ownsRevision(machine.snapshot())
      : current();

  // Adopt only the boundary returned by the operation, never the machine's
  // current epoch: a human may have interrupted while its commit was awaited.
  const committed = (result: TransitionResult, nextStatus = status) => {
    if (!result.ok) return false;
    revision = result.revision!;
    controlEpoch = result.controlEpoch!;
    status = nextStatus;
    return canFinish();
  };

  return {
    current,
    canFinish,
    ownsMachine,
    retiring,
    assertCurrent() {
      if (!current())
        throw new DOMException('Goal work was superseded', 'AbortError');
    },
    async mutate(fn: (goal: GoalState) => void, opts: MutationOptions) {
      const result = await machine.mutate(fn, {
        ...opts,
        guard: goal => current(goal) && (opts.guard?.(goal) ?? true),
      });
      return committed(result);
    },
    async transition(target: GoalStatus, opts: TransitionOptions) {
      const terminal = TERMINAL_STATUSES.has(target);
      const apply = async () => {
        const ordered = terminal ? session.listMachines?.() : undefined;
        const index = ordered?.indexOf(machine) ?? -1;
        const next = index < 0 ? undefined : ordered?.[index + 1]?.state;
        const result = await machine.transition(target, {
          ...opts,
          successorStepId:
            index >= 0
              ? (next?.sequenceStepId ?? next?.goalId ?? '')
              : undefined,
          guard: goal => current(goal) && (opts.guard?.(goal) ?? true),
        });
        return committed(result, target);
      };
      // Select the successor and commit under the same lock as replacement.
      // Release it before any host call or subsequent promotion.
      return terminal && session.withLifecycle
        ? session.withLifecycle(apply)
        : apply();
    },
    async recordClaim(claim: Parameters<GoalStateMachine['recordClaim']>[0]) {
      return committed(await machine.recordClaim(claim, {guard: current}));
    },
    async persist() {
      if (!canFinish()) return false;
      const saved = await session.persist();
      return saved && canFinish();
    },
  };
}

export type GoalWorkScope = ReturnType<typeof createGoalWorkScope>;
