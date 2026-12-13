import type {HookDeps, SessionContext} from './hooks-types.ts';
import type {GoalStateMachine} from './state-machine.ts';
import {recordHumanTurn} from './human-turn.ts';

/**
 * Chat and transcript discovery share one ownership rule. A late input can
 * still belong to a sibling, while a newer activation must keep its turn.
 * Fence matching work synchronously, before any storage call can yield.
 */
export function interruptForInput(
  runtime: HookDeps['runtime'],
  session: SessionContext | undefined,
  sessionID: string,
  all: GoalStateMachine[],
  input: Parameters<typeof recordHumanTurn>[2],
) {
  const accepts = (machine: GoalStateMachine) =>
    machine.acceptsHostInput(input.eventCreatedAt);
  const machines = all.filter(accepts);
  const sessionWide = machines.length === all.length;
  if (sessionWide) recordHumanTurn(runtime, sessionID, input);
  let clearedIntent = false;
  for (const machine of machines) {
    if (machine.state.status === 'complete') continue;
    machine.interruptWork();
    if (session?.getPendingIntent(machine.state.goalId)) clearedIntent = true;
    session?.setPendingIntent(machine.state.goalId, null);
  }
  if (sessionWide) runtime?.continuationControllers.get(sessionID)?.abort();

  // Keep the poller's normal grace period while the host answers steering.
  async function clearRetries(): Promise<boolean> {
    const pending = machines.filter(m => (m.state.attestationRetryAt ?? 0) > 0);
    const results = await Promise.all(
      pending.map(machine =>
        machine.mutate(
          goal => {
            goal.attestationRetryAt = 0;
          },
          {
            source: 'chat-message',
            detail: 'Cleared pending attestation retry on human steering',
            skipRevision: true,
            skipPersist: true,
            guard: goal =>
              accepts(machine) &&
              (goal.status === 'active' || goal.finalizing) &&
              (goal.attestationRetryAt ?? 0) > 0,
          },
        ),
      ),
    );
    return clearedIntent || results.some(result => result.ok);
  }

  return {machines, sessionWide, accepts, clearRetries};
}
