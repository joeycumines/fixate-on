import type {GoalStateMachine} from './state-machine.ts';

interface ActivationRegistry {
  pendingActivations?: Map<string, Set<ActivationStops>>;
}

interface SessionStop {
  stopReason: string;
  detail: string;
  interrupted?: boolean;
  stopReasons: ReadonlySet<string>;
  applies?: (machine: GoalStateMachine) => boolean;
}

function pause(
  machine: GoalStateMachine,
  stop: SessionStop,
  current?: () => boolean,
) {
  return machine.pause({
    guard: () => (current?.() ?? true) && (stop.applies?.(machine) ?? true),
    source: 'chat-message',
    stopReason: stop.stopReason,
    detail: stop.detail,
    restate: {stopReasons: stop.stopReasons},
  });
}

/** Stop ownership begins at command admission, even while an earlier
 * replacement holds the session lock. A later question changes the human
 * handoff, but cannot revoke a stop already received by this command. */
export class ActivationStops {
  private readonly stops: SessionStop[] = [];
  private readonly superseded = new WeakSet<GoalStateMachine>();
  private readonly listeners: Set<ActivationStops>;
  constructor(
    private readonly runtime: ActivationRegistry,
    private readonly sessionID: string,
  ) {
    const pending = (runtime.pendingActivations ??= new Map());
    this.listeners = pending.get(sessionID) ?? new Set();
    this.listeners.add(this);
    pending.set(sessionID, this.listeners);
  }

  remember(stop: SessionStop) {
    this.stops.push(stop);
  }

  // An already-active resume does not change revision. Supersede earlier
  // commands' stop replays for this goal in admission order, including
  // untimed input and commands received within the same millisecond.
  supersedeEarlier(machine: GoalStateMachine) {
    for (const earlier of this.listeners) {
      if (earlier === this) break;
      earlier.superseded.add(machine);
    }
  }

  private matching(machine: GoalStateMachine) {
    // A chat stop covers the queue. An interrupt belongs to the current
    // execution only. Discard stale arrivals before choosing between them.
    let interrupt: SessionStop | undefined;
    for (const stop of this.stops) {
      if (stop.applies?.(machine) === false) continue;
      if (stop.stopReason === 'explicit pause') return stop;
      interrupt = stop;
    }
    return interrupt;
  }

  async apply(machines: GoalStateMachine[], revision: number) {
    const results = await Promise.all(
      machines.map(machine => {
        const stop = this.matching(machine);
        if (!stop) return;
        return pause(
          machine,
          stop,
          () =>
            machine.currentRevision === revision &&
            !this.superseded.has(machine),
        );
      }),
    );
    return results.some(result => result?.changed);
  }

  get received() {
    return this.stops.length > 0;
  }

  release() {
    this.listeners.delete(this);
    if (!this.listeners.size)
      this.runtime.pendingActivations?.delete(this.sessionID);
  }
}

/** Enqueue every stop before yielding so a slow sibling cannot put an
 * older stop behind a newer named resume. */
export async function pauseSession(
  runtime: ActivationRegistry | undefined,
  session: {sessionID: string; persist(): Promise<boolean>},
  machines: GoalStateMachine[],
  stop: SessionStop,
) {
  if (stop.stopReason === 'explicit pause' || stop.interrupted) {
    // Keep the host error on the current execution. Only an interruption
    // carries over to work admitted but not yet committed.
    const pending = stop.interrupted
      ? {...stop, stopReason: 'execution interrupted'}
      : stop;
    for (const activation of runtime?.pendingActivations?.get(
      session.sessionID,
    ) ?? [])
      activation.remember(pending);
  }
  const results = await Promise.all(
    machines.map(machine => pause(machine, stop)),
  );
  if (results.some(result => result.changed)) await session.persist();
}
