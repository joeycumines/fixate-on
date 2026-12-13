import {expect} from 'bun:test';

// Hold one kind of timer while real host and persistence timers keep running.
// clearTimeout must cancel a captured callback just as it would on the host.
export function captureTimeout(expectedDelay: number) {
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  type Handle = ReturnType<typeof setTimeout>;
  const pending = new Map<Handle, () => void>();
  const delays: Array<number | undefined> = [];
  globalThis.setTimeout = ((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    delays.push(delay);
    if (delay !== expectedDelay) return set(fn, delay, ...args);
    const timer = {
      unref() {
        return this;
      },
    } as Handle;
    pending.set(timer, () => fn(...args));
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = (timer => {
    if (!pending.delete(timer as Handle))
      clear(timer as Parameters<typeof clearTimeout>[0]);
  }) as typeof clearTimeout;
  return {
    delays,
    get pendingCount() {
      return pending.size;
    },
    fire() {
      expect(pending.size).toBe(1);
      const [handle, callback] = pending.entries().next().value!;
      pending.delete(handle);
      callback();
    },
    restore() {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
    },
  };
}
