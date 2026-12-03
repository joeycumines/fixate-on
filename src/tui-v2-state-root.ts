/**
 * Resolves which state root the 2.x companion reads.
 *
 * Precedence: the companion's own `stateRoot` option, then the root reported by
 * the server plugin for the workspace location, then the companion's fallback
 * (`FIXATE_ON_STATE_ROOT` or the default, see `resolveStateRoot`). The server's
 * report outranks the companion's environment because it names where state is
 * actually written.
 */

import {GOAL_STATE_ROOT_RPC, parseStateRootReply} from './state-root-rpc.ts';
import {resolveStateRoot} from './tui-disk-state.ts';

/** The slice of the host's RPC client this module calls. */
export interface StateRootRpcClient {
  rpc?: (definition: typeof GOAL_STATE_ROOT_RPC) => {
    root?: (
      input: Record<string, never>,
      options?: {location?: {directory: string}; signal?: AbortSignal},
    ) => Promise<unknown>;
  };
}

export interface StateRootResolver {
  /**
   * The absolute state root for a workspace directory. Always absolute, so a
   * reported path and the fallback compare equal when they are the same place.
   * Answers are cached until `invalidate`, and the fallback with them, so an
   * absent server plugin costs one wait.
   */
  resolve(directory: string): Promise<string>;
  /** Drops cached answers and cancels in-flight queries. */
  invalidate(): void;
  /** Cancels in-flight queries and prevents further RPC lookups. */
  dispose(): void;
  /** Whether `dispose()` has been called. */
  isDisposed(): boolean;
}

export interface StateRootResolverOptions {
  explicit: string | undefined;
  client: StateRootRpcClient;
  /** Attempts before falling back; the server plugin may still be activating. */
  attempts?: number;
  retryMs?: number;
  /** Bound on one request, so a hung server cannot stall the dashboard. */
  requestTimeoutMs?: number;
}

const DEFAULT_ATTEMPTS = 6;
const DEFAULT_RETRY_MS = 500;
const DEFAULT_REQUEST_TIMEOUT_MS = 2000;

function unrefTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
  if (timer && typeof (timer as {unref?: () => void}).unref === 'function') {
    (timer as {unref: () => void}).unref();
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(done => {
    const onAbort = () => {
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      done();
    }, ms);
    unrefTimer(timer);
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

export function createStateRootResolver(
  options: StateRootResolverOptions,
): StateRootResolver {
  const explicitRoot =
    typeof options.explicit === 'string' && options.explicit.trim().length > 0
      ? options.explicit
      : undefined;
  const {client} = options;
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const cache = new Map<string, Promise<string>>();
  // Survives invalidation: a server that stops answering has not moved its root.
  const lastReported = new Map<string, string>();
  let generation = 0;
  let disposed = false;
  let activeController = new AbortController();

  const ask = async (
    directory: string,
    signal: AbortSignal,
  ): Promise<string | undefined> => {
    if (signal.aborted) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const channel = client.rpc?.(GOAL_STATE_ROOT_RPC);
      if (typeof channel?.root !== 'function') return undefined;
      // Without a location the host answers for the server process's own
      // directory, which on a shared background server is another workspace.
      const reply = channel.root(
        {},
        {location: {directory}, signal: controller.signal},
      );
      const cancelled = new Promise<undefined>(done => {
        onAbort = () => {
          controller.abort();
          done(undefined);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, {once: true});
        timer = setTimeout(onAbort, requestTimeoutMs);
        unrefTimer(timer);
      });
      return parseStateRootReply(await Promise.race([reply, cancelled]));
    } catch {
      // The plugin is not active at this location yet, or predates this RPC.
      return undefined;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  };

  const query = async (
    directory: string,
    gen: number,
    signal: AbortSignal,
  ): Promise<string | undefined> => {
    if (typeof client.rpc !== 'function') return undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (signal.aborted || gen !== generation) return undefined;
      if (attempt > 0) {
        await abortableSleep(retryMs, signal);
        if (signal.aborted || gen !== generation) return undefined;
      }
      const root = await ask(directory, signal);
      if (signal.aborted || gen !== generation) return undefined;
      if (root !== undefined) {
        lastReported.set(directory, root);
        return root;
      }
    }
    return lastReported.get(directory);
  };

  return {
    resolve(directory: string): Promise<string> {
      if (explicitRoot !== undefined)
        return Promise.resolve(resolveStateRoot(directory, explicitRoot));
      if (disposed)
        return Promise.resolve(
          resolveStateRoot(directory, lastReported.get(directory)),
        );
      const cached = cache.get(directory);
      if (cached) return cached;
      const gen = generation;
      const signal = activeController.signal;
      const pending = query(directory, gen, signal).then(reported =>
        resolveStateRoot(directory, reported ?? lastReported.get(directory)),
      );
      cache.set(directory, pending);
      return pending;
    },
    invalidate(): void {
      generation++;
      cache.clear();
      activeController.abort();
      if (!disposed) activeController = new AbortController();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      generation++;
      cache.clear();
      activeController.abort();
    },
    isDisposed(): boolean {
      return disposed;
    },
  };
}
