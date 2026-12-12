import {afterEach, describe, expect, spyOn, test} from 'bun:test';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import * as disk from '../src/tui-disk-state.ts';
import type {DiskGoalRead} from '../src/tui-disk-state.ts';
import {createGoalState} from '../src/state-machine.ts';
import {GOAL_STATE_ROOT_CHANGED} from '../src/state-root-rpc.ts';
import {
  createTuiStateStore,
  serializeGoalForTui,
  encodeGoalToolMetadata,
} from '../src/tui-state.ts';
import {wireV2Events} from '../src/tui-v2-events.ts';
import {createStateRootResolver} from '../src/tui-v2-state-root.ts';
import {deferred, waitFor} from './wait-for.ts';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function readable(condition: string): DiskGoalRead {
  const snapshot = serializeGoalForTui(
    createGoalState('ses_refresh', condition),
  );
  return {
    snapshots: [snapshot],
    filesRead: 1,
    stateDirMissing: false,
    readableSessions: new Set([snapshot.sessionID]),
  };
}

function fixture() {
  const directory = join(tmpdir(), 'fixate-controlled-root-refresh');
  const source = spyOn(disk, 'readDiskGoalSnapshots');
  cleanup.push(() => source.mockRestore());
  const store = createTuiStateStore();
  const handlers = new Map<string, Set<(event: unknown) => void>>();
  const requests: Array<{
    directory?: string;
    signal?: AbortSignal;
    reply: ReturnType<typeof deferred<unknown>>;
  }> = [];
  const stateRoots = createStateRootResolver({
    explicit: undefined,
    attempts: 1,
    requestTimeoutMs: 10_000,
    client: {
      rpc: () => ({
        root: (_input, options) => {
          const reply = deferred<unknown>();
          requests.push({
            directory: options?.location?.directory,
            signal: options?.signal,
            reply,
          });
          return reply.promise;
        },
      }),
    },
  });
  const wiring = wireV2Events({
    context: {
      data: {
        on: (type, handler) => {
          const listeners = handlers.get(type) ?? new Set();
          handlers.set(type, listeners.add(handler));
          return () => listeners.delete(handler);
        },
      },
      ui: {toast: {show: () => {}}},
      attention: {notify: async () => {}},
    },
    store,
    stateRoots,
    resolveWorkspaceDir: async () => directory,
    disarmWatchdogs: () => {},
    log: () => {},
  });
  cleanup.push(() => wiring.dispose());
  return {
    directory,
    requests,
    source,
    store,
    wiring,
    emit: (type: string, event: unknown = {}) => {
      for (const handler of handlers.get(type) ?? []) handler(event);
    },
    listeners: () => [...handlers.values()].reduce((n, set) => n + set.size, 0),
  };
}

describe('v2 refresh binding', () => {
  test('canceled discovery never binds its fallback before the replacement answer', async () => {
    const {directory, requests, source, store, wiring, emit} = fixture();
    const replacement = readable('replacement root');
    source.mockResolvedValue(replacement);
    const refresh = wiring.refresh();
    await waitFor(() => requests.length === 1, 'the initial root request');

    emit(GOAL_STATE_ROOT_CHANGED);
    await waitFor(() => requests.length === 2, 'the replacement root request');
    expect(requests[0].signal?.aborted).toBe(true);
    // The canceled resolver returns its fallback, but binding must discard it.
    expect(source).not.toHaveBeenCalled();
    requests[0].reply.resolve({stateRoot: join(directory, 'obsolete')});
    requests[1].reply.resolve({stateRoot: join(directory, 'replacement')});

    expect(await refresh).toBe(directory);
    expect(store.getAllSnapshots()).toEqual(
      replacement.snapshots.map(snapshot => ({...snapshot, origin: 'disk'})),
    );
    expect(source.mock.calls.length).toBeGreaterThan(0);
    expect(
      source.mock.calls.every(
        call => call[2] === join(directory, 'replacement'),
      ),
    ).toBe(true);
    expect(requests.map(request => request.directory)).toEqual([
      directory,
      directory,
    ]);
  });

  test('a foreground refresh follows a root replaced during its pending read', async () => {
    const {directory, requests, source, store, wiring, emit} = fixture();
    const original = readable('original root');
    const replacement = readable('replacement root');
    const oldRead = deferred<DiskGoalRead>();
    const newRead = deferred<DiskGoalRead>();
    cleanup.push(() => oldRead.resolve(original));
    cleanup.push(() => newRead.resolve(replacement));
    let holdOldRead = false;
    let oldReadStarted = false;
    let newReadStarted = false;
    source.mockImplementation(async (_directory, _path, root) => {
      if (root === join(directory, 'replacement')) {
        newReadStarted = true;
        return newRead.promise;
      }
      if (holdOldRead) {
        oldReadStarted = true;
        return oldRead.promise;
      }
      return original;
    });
    const initial = wiring.refresh();
    await waitFor(() => requests.length === 1, 'the initial root request');
    requests[0].reply.resolve({stateRoot: join(directory, 'original')});
    await initial;
    expect(store.getAllSnapshots().map(s => s.condition)).toEqual([
      'original root',
    ]);

    holdOldRead = true;
    let finished = false;
    const refresh = wiring.refresh().then(result => {
      finished = true;
      return result;
    });
    await waitFor(() => oldReadStarted, 'the foreground read of the old root');
    emit(GOAL_STATE_ROOT_CHANGED);
    await waitFor(() => requests.length === 2, 'the replacement root request');
    requests[1].reply.resolve({stateRoot: join(directory, 'replacement')});
    await waitFor(() => newReadStarted, 'the replacement root disk read');

    oldRead.resolve(original);
    // Drain the canceled read's promise reactions while the new read is held.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(finished).toBe(false);
    expect(store.getAllSnapshots()).toEqual([]);
    newRead.resolve(replacement);

    expect(await refresh).toBe(directory);
    expect(store.getAllSnapshots().map(s => s.condition)).toEqual([
      'replacement root',
    ]);
  });

  test('disposal cancels discovery without starting a reader or retaining listeners', async () => {
    const {directory, requests, source, store, wiring, listeners} = fixture();
    source.mockResolvedValue(readable('must not appear'));
    const refresh = wiring.refresh();
    await waitFor(() => requests.length === 1, 'the pending root request');

    wiring.dispose();
    requests[0].reply.resolve({stateRoot: join(directory, 'late')});

    expect(await refresh).toBeUndefined();
    expect(requests[0].signal?.aborted).toBe(true);
    expect(source).not.toHaveBeenCalled();
    expect(store.getAllSnapshots()).toEqual([]);
    expect(listeners()).toBe(0);
  });
});

test('a shared server cannot add a foreign worktree to the active dashboard', async () => {
  const {directory, requests, source, store, wiring, emit} = fixture();
  source.mockResolvedValue(readable('on disk'));
  const refresh = wiring.refresh();
  await waitFor(() => requests.length === 1, 'root request');
  requests[0].reply.resolve({stateRoot: join(directory, 'goals')});
  await refresh;
  const send = (path: string, sessionID: string, description: string) => {
    const snapshot = serializeGoalForTui(
      createGoalState(sessionID, description),
    );
    emit('session.tool.success', {
      location: {directory: path},
      data: {
        sessionID,
        metadata: encodeGoalToolMetadata([
          {kind: 'create', timestamp: Date.now(), sessionID, snapshot},
        ]),
      },
    });
  };
  send(directory + '-other', 'ses_ignored', 'foreign worktree');
  send(directory, 'ses_nearby', 'same worktree');
  expect(
    store
      .getAllSnapshots()
      .map(s => s.condition)
      .sort(),
  ).toEqual(['on disk', 'same worktree']);
});
