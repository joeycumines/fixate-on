/**
 * Wall-clock fallback timer for host environments that do not emit idle events.
 * Manages interval scheduling and serializes work per session.
 */

export interface IdlePoller {
  start(): void;
  stop(): void;
}

export function createIdlePoller(
  intervalMs: number,
  sessions: () => Iterable<string>,
  tick: (sessionID: string) => Promise<void>,
): IdlePoller {
  let timer: ReturnType<typeof setInterval> | null = null;
  // A transcript read or completion judge can span many intervals. Only
  // that session must wait, including on the next sweep.
  const running = new Set<string>();
  const runSession = async (id: string): Promise<void> => {
    if (running.has(id)) return;
    running.add(id);
    try {
      await tick(id);
    } catch {
      // Retry this session on the next interval.
    } finally {
      running.delete(id);
    }
  };

  const runTick = async (): Promise<void> => {
    await Promise.all([...sessions()].map(runSession));
  };

  return {
    start(): void {
      if (timer) return;
      timer = setInterval(runTick, intervalMs);
      // Allow process exit even if timer is active.
      (timer as unknown as {unref?: () => void}).unref?.();
    },
    stop(): void {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}

export interface QuietWindow {
  key: string;
  since: number;
}

/**
 * Stability gate for synthetic idle polling: fires only when the latest message
 * fingerprint has remained unchanged for at least `quietMs`.
 * A changed fingerprint indicates an active turn and resets the window.
 */
export function evaluateQuietWindow(
  prev: QuietWindow | undefined,
  now: number,
  key: string,
  quietMs: number,
): {fire: boolean; next: QuietWindow} {
  if (!prev || prev.key !== key) {
    return {fire: false, next: {key, since: now}};
  }
  if (now - prev.since < quietMs) {
    return {fire: false, next: prev};
  }
  return {fire: true, next: {key, since: now}};
}
