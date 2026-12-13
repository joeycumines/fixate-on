import type {GoalState, GoalStateMachine} from './state-machine.ts';

// A persisted marker without a retained dispatch normally means the process
// restarted. While its command is still preparing the dispatch, only that
// command may supply or waive the inputs. Replacement goals get fresh machines.
const owners = new WeakMap<GoalStateMachine, KickoffPreparation>();

export function preparingKickoff(
  machine: GoalStateMachine,
  requester?: KickoffPreparation,
): boolean {
  const owner = owners.get(machine);
  return owner !== undefined && owner !== requester;
}

/** Only a single user pause can follow an accepted activation without
 * transferring its inputs to a different edit or run. */
export function pausedAfterActivation(
  goal: Readonly<GoalState>,
  revision?: number,
): boolean {
  return (
    revision !== undefined &&
    goal.revision === revision + 1 &&
    goal.status === 'paused' &&
    (goal.stopReason === 'explicit pause' ||
      goal.stopReason === 'paused' ||
      goal.stopReason === 'execution interrupted')
  );
}

export class KickoffPreparation {
  private target?: GoalStateMachine;

  /** Claim at creation or inside the same lock as activation or edit. */
  claim(machine: GoalStateMachine): boolean {
    if (this.target) return this.target === machine;
    if (preparingKickoff(machine)) return false;
    owners.set(machine, this);
    this.target = machine;
    return true;
  }

  owns(machine: GoalStateMachine): boolean {
    return this.target === machine;
  }

  release(): void {
    if (this.target) owners.delete(this.target);
    this.target = undefined;
  }
}
