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
  listMachines?: () => GoalStateMachine[];
  getMachine?: () => GoalStateMachine | null | undefined;
}

export interface GoalWorkDeps {
  runtime?: {
    disposed: boolean;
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
  const ownsMachine = () =>
    !deps.runtime?.disposed &&
    deps.runtime?.canDriveSession?.(sessionID) !== false &&
    (session.listMachines
      ? session.listMachines().includes(machine)
      : !session.getMachine || session.getMachine() === machine);
  const current = (goal: Readonly<GoalState> = machine.snapshot()) =>
    ownsMachine() &&
    machine.currentControlEpoch === controlEpoch &&
    goal.runId === observed.runId &&
    goal.status === status &&
    goal.revision === revision;

  // Adopt only the boundary returned by the operation, never the machine's
  // current epoch: a human may have interrupted while its commit was awaited.
  const committed = (result: TransitionResult, nextStatus = status) => {
    if (!result.ok) return false;
    revision = result.revision!;
    controlEpoch = result.controlEpoch!;
    status = nextStatus;
    return current();
  };

  return {
    current,
    ownsMachine,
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
      const result = await machine.transition(target, {
        ...opts,
        guard: goal => current(goal) && (opts.guard?.(goal) ?? true),
      });
      return committed(result, target);
    },
    async recordClaim(claim: Parameters<GoalStateMachine['recordClaim']>[0]) {
      return committed(await machine.recordClaim(claim, {guard: current}));
    },
    async persist() {
      if (!current()) return false;
      const saved = await session.persist();
      return saved && current();
    },
  };
}

export type GoalWorkScope = ReturnType<typeof createGoalWorkScope>;
