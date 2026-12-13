import {
  BACKGROUND_PAUSE_STOP_REASON,
  MAX_BACKGROUND_WAIT_MS,
  type BackgroundDeferral,
} from './background-deferral.ts';
import type {HookDeps, SessionContext} from './hooks-types.ts';
import type {GoalState, GoalStateMachine} from './state-machine.ts';

const receiptText =
  'Background job completion was not reported within 15 minutes, so automatic continuation was paused.';

type Guard = () => boolean;
type Receipt = {
  added: boolean;
  recorded: boolean;
};

const backgroundPaused = (goal: Readonly<GoalState>) =>
  goal.status === 'paused' && goal.stopReason === BACKGROUND_PAUSE_STOP_REASON;

// The pause and its notice have separate guards. A crash between their
// commits leaves a durable pause whose next continuation still needs context.
export const needsBackgroundNotice = (goal: Readonly<GoalState>) =>
  backgroundPaused(goal) &&
  !goal.pendingNotices.some(n => n.kind === 'background-completion-unreported');

export async function recoverBackgroundNotice(machine: GoalStateMachine) {
  if (!needsBackgroundNotice(machine.state)) return;
  await machine.addNotice('background-completion-unreported', receiptText, {
    skipPersist: false,
    guard: needsBackgroundNotice,
  });
}

const runnable = (goal: Readonly<GoalState>) =>
  goal.status === 'active' || goal.status === 'finalizing' || goal.finalizing;

export function registerBackgroundPauses(
  deps: HookDeps,
  machines: (session: SessionContext | undefined) => GoalStateMachine[],
) {
  const runtime = deps.runtime;
  if (!runtime) return;
  const owns = (id: string) =>
    !runtime.disposed && runtime.canDriveSession?.(id) !== false;
  const inFlight = new Map<string, Promise<void>>();
  // A machine commits in memory before awaiting its WAL write. Retain the
  // receipt through either write failing, or a sibling failing later.
  const pending = new WeakMap<GoalStateMachine, Receipt>();

  runtime.resumeBackgroundPause = async (id, current) => {
    if (!current() || !owns(id)) return;
    const session = deps.getSessionContext(id);
    if (!session) return;
    const results = await Promise.all(
      machines(session).map(machine =>
        machine.transition('active', {
          source: 'idle-handler',
          detail: 'Resumed automatically when the host started model work.',
          keepRecoveryBudget: true,
          guard: goal =>
            current() &&
            owns(id) &&
            machines(session).includes(machine) &&
            backgroundPaused(goal),
        }),
      ),
    );
    if (results.some(result => result.ok) && owns(id)) await session.persist();
  };

  async function record(
    machine: GoalStateMachine,
    current: Guard,
  ): Promise<Guard | 'interrupted' | undefined> {
    // Only this serialized expiry can create a background pause. A question
    // interrupts new work, but it doesn't take over an existing pause.
    const ownsPause = (receipt: Receipt) =>
      current() &&
      pending.get(machine) === receipt &&
      backgroundPaused(machine.state);
    let receipt = pending.get(machine);
    if (runnable(machine.state)) {
      const epoch = machine.currentControlEpoch;
      receipt = {added: false, recorded: false};
      pending.set(machine, receipt);
      const result = await machine.transition('paused', {
        source: 'idle-handler',
        stopReason: BACKGROUND_PAUSE_STOP_REASON,
        detail: receiptText,
        guard: goal =>
          current() && machine.currentControlEpoch === epoch && runnable(goal),
      });
      if (!result.ok) {
        pending.delete(machine);
        if (current() && runnable(machine.state)) return 'interrupted';
        return;
      }
    } else if (receipt && backgroundPaused(machine.state)) {
      // This machine still owns the unwritten pause. Sibling progress may
      // have replaced the job report while another job stayed overdue.
      if (!receipt.recorded) {
        // An ordinary message may have interrupted work while the same pause
        // remained in memory. Retry the write without duplicating its notice.
        const result = await machine.mutate(() => {}, {
          source: 'idle-handler',
          detail: 'Recorded the background wait after a failed write.',
          skipRevision: true,
          guard: goal => current() && backgroundPaused(goal),
        });
        if (!result.ok) return;
      }
    } else {
      pending.delete(machine);
      return;
    }
    const paused = receipt;
    if (!paused.added) {
      await machine.addNotice('background-completion-unreported', receiptText, {
        skipPersist: false,
        guard: () => {
          // This runs under the mutation lock immediately before insertion.
          paused.added = ownsPause(paused);
          return paused.added;
        },
      });
      if (!paused.added) return;
    }
    paused.recorded = true;
    return () => ownsPause(paused);
  }

  async function expire(
    id: string,
    observed: BackgroundDeferral,
    nativeIdle?: Guard,
  ) {
    if (
      !runtime ||
      !owns(id) ||
      runtime.backgroundDeferrals?.get(id) !== observed
    )
      return;
    const idle =
      nativeIdle ??
      (runtime.prepareSessionIdle
        ? await runtime.prepareSessionIdle(id)
        : () => true);
    if (!idle?.() || runtime.backgroundDeferrals?.get(id) !== observed) return;
    // Native reports have already refreshed their children before enqueueing.
    const wait =
      !nativeIdle && runtime.refreshBackgroundDeferral
        ? await runtime.refreshBackgroundDeferral(id)
        : observed;
    if (!wait || Date.now() - wait.since < MAX_BACKGROUND_WAIT_MS) return;
    const current = () =>
      idle() && owns(id) && runtime.backgroundDeferrals?.get(id) === wait;
    if (!current()) return;
    const session = deps.getSessionContext(id);
    const receipts = new Map<GoalStateMachine, Guard>();
    for (const machine of machines(session)) {
      if (!current()) return;
      const active = await record(
        machine,
        () => current() && machines(session).includes(machine),
      );
      // Admission can lose to steering while the job is still overdue.
      // Leave the original clock and any sibling receipts for a fresh check.
      if (active === 'interrupted') return;
      if (active) receipts.set(machine, active);
    }
    if (!current()) return;
    if (receipts.size && session) await session.persist();
    if ([...receipts.values()].some(active => active())) {
      try {
        await deps.announceGoalDecision?.(id, receiptText);
      } catch (error) {
        await deps.logError('Failed to announce background-wait pause', error);
      }
    }
    for (const machine of receipts.keys()) pending.delete(machine);
    if (current()) {
      runtime.backgroundDeferrals?.delete(id);
      runtime.backgroundBlockedUntil.delete(id);
    }
  }

  runtime.escalateBackgroundDeferral = async (id, nativeIdle) => {
    const observed = runtime.backgroundDeferrals?.get(id);
    if (
      !observed ||
      !owns(id) ||
      Date.now() - observed.since < MAX_BACKGROUND_WAIT_MS
    )
      return;
    const previous = inFlight.get(id) ?? Promise.resolve();
    const run = previous.then(() => expire(id, observed, nativeIdle));
    // Only the caller sees an error. The next expiry may retry the same wait.
    const settled = run.catch(() => {});
    inFlight.set(id, settled);
    try {
      await run;
    } finally {
      if (inFlight.get(id) === settled) inFlight.delete(id);
    }
  };
}
