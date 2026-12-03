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
  /** Drops cached answers, for a reconnect or a re-registered server plugin. */
  invalidate(): void;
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

export function createStateRootResolver(
  options: StateRootResolverOptions,
): StateRootResolver {
  const {explicit, client} = options;
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const cache = new Map<string, Promise<string>>();
  // Survives invalidation: a server that stops answering has not moved its root.
  const lastReported = new Map<string, string>();

  const ask = async (directory: string): Promise<string | undefined> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const channel = client.rpc?.(GOAL_STATE_ROOT_RPC);
      if (typeof channel?.root !== 'function') return undefined;
      // Without a location the host answers for the server process's own
      // directory, which on a shared background server is another workspace.
      const reply = channel.root(
        {},
        {location: {directory}, signal: controller.signal},
      );
      const timeout = new Promise<undefined>(done => {
        timer = setTimeout(() => {
          controller.abort();
          done(undefined);
        }, requestTimeoutMs);
      });
      return parseStateRootReply(await Promise.race([reply, timeout]));
    } catch {
      // The plugin is not active at this location yet, or predates this RPC.
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  const query = async (directory: string): Promise<string | undefined> => {
    if (typeof client.rpc !== 'function') return undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await new Promise(done => setTimeout(done, retryMs));
      const root = await ask(directory);
      if (root !== undefined) {
        lastReported.set(directory, root);
        return root;
      }
    }
    return lastReported.get(directory);
  };

  return {
    resolve(directory: string): Promise<string> {
      if (explicit !== undefined)
        return Promise.resolve(resolveStateRoot(directory, explicit));
      const cached = cache.get(directory);
      if (cached) return cached;
      const pending = query(directory).then(reported =>
        resolveStateRoot(directory, reported),
      );
      cache.set(directory, pending);
      return pending;
    },
    invalidate(): void {
      cache.clear();
    },
  };
}
