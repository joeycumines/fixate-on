// state-root-rpc.test.ts — the 2.x companion reads the state root the server
// plugin resolved, with nothing configured on the companion's own entry.
//
// The 2.x host auto-loads a server plugin's `./tui` WITHOUT that plugin's
// options (packages/tui/src/plugin/context.tsx, v2.4.3), so a `stateRoot` set in
// opencode.json reaches the companion only through this RPC.
import {afterEach, describe, expect, test} from 'bun:test';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {
  GOAL_STATE_ROOT_CHANGED,
  GOAL_STATE_ROOT_RPC,
  parseStateRootReply,
  registerStateRootRpc,
  type GoalStateRootReply,
} from '../src/state-root-rpc.ts';
import {createStateRootResolver} from '../src/tui-v2-state-root.ts';
import {createDiskRefreshLoop} from '../src/tui-companion-refresh.ts';
import {resolveStateRoot} from '../src/tui-disk-state.ts';
import {createTuiStateStore} from '../src/tui-state.ts';
import {encodeGoalToolMetadata, serializeGoalForTui} from '../src/tui-state.ts';
import {createGoalState} from '../src/state-machine.ts';
import {wireGoalCommandOutput} from '../src/tui-v2-command-output.ts';
import GoalTuiPluginV2 from '../src/tui-v2.ts';
import {setup as setupServer} from '../src/plugin-v2.ts';
import {writeSessionState} from './tui-fixture.ts';
import {waitFor} from './wait-for.ts';

const directories: string[] = [];
function workspace(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'state-root-rpc-')));
  directories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, {recursive: true, force: true});
});

type RootCall = {directory: string | undefined};

/** A host RPC client that answers `root` from a replaceable function. */
function rpcClient(answer: (call: RootCall) => Promise<unknown>) {
  const calls: RootCall[] = [];
  return {
    calls,
    client: {
      rpc: (definition: {id: string}) =>
        definition.id === GOAL_STATE_ROOT_RPC.id
          ? {
              root: async (
                _input: unknown,
                options?: {location?: {directory: string}},
              ) => {
                const call = {directory: options?.location?.directory};
                calls.push(call);
                return answer(call);
              },
            }
          : {latest: async () => null},
    },
  };
}

const unavailable = async (): Promise<never> => {
  throw Object.assign(new Error('RPC is unavailable'), {
    type: 'rpc.unavailable',
  });
};

describe('state root resolver', () => {
  test('asks for the workspace location and caches the answer', async () => {
    const {client, calls} = rpcClient(async () => ({stateRoot: '/srv/root'}));
    const resolver = createStateRootResolver({explicit: undefined, client});
    expect(
      await Promise.all([resolver.resolve('/w'), resolver.resolve('/w')]),
    ).toEqual([resolve('/srv/root'), resolve('/srv/root')]);
    expect(calls).toEqual([{directory: '/w'}]);
  });

  test("the companion's own option wins without asking", async () => {
    const {client, calls} = rpcClient(async () => ({stateRoot: '/srv/root'}));
    const resolver = createStateRootResolver({explicit: 'mine', client});
    expect(await resolver.resolve('/w')).toBe(resolve('/w', 'mine'));
    expect(calls).toEqual([]);
  });

  test('retries while the server plugin is still activating', async () => {
    let attempt = 0;
    const {client} = rpcClient(async () =>
      ++attempt < 3 ? unavailable() : {stateRoot: '/late'},
    );
    const resolver = createStateRootResolver({
      explicit: undefined,
      client,
      retryMs: 0,
    });
    expect(await resolver.resolve('/w')).toBe(resolve('/late'));
    expect(attempt).toBe(3);
  });

  test('a host without RPC, an older plugin and a malformed reply all fall back', async () => {
    const bounds = {attempts: 2, retryMs: 0};
    const replies = [unavailable, async () => ({stateRoot: 7})];
    for (const reply of replies) {
      const {client, calls} = rpcClient(reply);
      const resolver = createStateRootResolver({
        explicit: undefined,
        client,
        ...bounds,
      });
      expect(await resolver.resolve('/w')).toBe(resolveStateRoot('/w'));
      expect(calls.length).toBe(2);
    }
    const none = createStateRootResolver({explicit: undefined, client: {}});
    expect(await none.resolve('/w')).toBe(resolveStateRoot('/w'));
  });

  test('a request that never settles is bounded', async () => {
    const {client} = rpcClient(() => new Promise(() => {}));
    const resolver = createStateRootResolver({
      explicit: undefined,
      client,
      attempts: 1,
      requestTimeoutMs: 1,
    });
    expect(await resolver.resolve('/w')).toBe(resolveStateRoot('/w'));
  });

  test('a server that stops answering has not moved its root', async () => {
    let up = true;
    const {client} = rpcClient(async () =>
      up ? {stateRoot: '/srv/root'} : unavailable(),
    );
    const resolver = createStateRootResolver({
      explicit: undefined,
      client,
      attempts: 1,
    });
    expect(await resolver.resolve('/w')).toBe(resolve('/srv/root'));
    up = false;
    resolver.invalidate();
    expect(await resolver.resolve('/w')).toBe(resolve('/srv/root'));
  });
});

describe('server registration', () => {
  test('a missing or broken RPC domain never fails plugin setup', async () => {
    await (
      await registerStateRootRpc(undefined, '/r')
    )();
    const broken = {
      register: async () => {
        throw new Error('no rpc');
      },
    };
    await (
      await registerStateRootRpc(broken, '/r')
    )();
  });

  test.each([
    ['relative option', 'custom/goals'],
    ['default', undefined],
  ])('the plugin reports the root it resolved (%s)', async (_l, stateRoot) => {
    const dir = workspace();
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
    const emitted: unknown[] = [];
    let disposed = 0;
    const registration = async () => ({dispose: async () => {}});
    const ctx = {
      app: {name: 'opencode', version: '2.4.3'},
      location: {directory: dir},
      options: stateRoot ? {stateRoot} : {},
      rpc: {
        register: async (
          definition: {id: string},
          methods: {root?: (input: unknown) => Promise<unknown>},
        ) => {
          if (methods.root) handlers.set(definition.id, methods.root);
          return {
            events: {
              emit: async (name: string, data: unknown) => {
                emitted.push([definition.id, name, data]);
              },
            },
            dispose: async () => {
              disposed++;
            },
          };
        },
      },
      session: {hook: registration, context: async () => []},
      event: {subscribe: async function* () {}},
      tool: {transform: registration},
      command: {transform: registration},
      agent: {transform: registration},
    } as unknown as Parameters<typeof setupServer>[0];
    const dispose = await setupServer(ctx);
    try {
      const reply = await handlers.get(GOAL_STATE_ROOT_RPC.id)?.({});
      expect(parseStateRootReply(reply)).toBe(
        join(dir, stateRoot ?? '.opencode/goals'),
      );
      expect(Object.keys(reply as GoalStateRootReply)).toEqual(['stateRoot']);
      // Announced after the handler answers, so a listener may ask at once.
      expect(emitted).toEqual([[GOAL_STATE_ROOT_RPC.id, 'changed', reply]]);
    } finally {
      await dispose?.();
    }
    // Both the receipt channel and this one release their registration.
    expect(disposed).toBe(2);
  });
});

const SESSION = 'ses_stateroot';

function goalState(condition: string) {
  return {
    version: 1,
    goals: [
      {
        goalId: `goal-${condition}`,
        sessionID: SESSION,
        condition,
        status: 'active',
        revision: 1,
      },
    ],
  };
}

function liveSnapshot(condition: string) {
  return serializeGoalForTui(createGoalState(SESSION, condition));
}

/** A 2.x TUI host; the focus picker exposes what the companion's store holds. */
function companionHost(directory: string, client: object, options = {}) {
  const handlers = new Map<string, Set<(event: unknown) => void>>();
  let commands: Array<{id: string; run: () => unknown}> = [];
  let listed: string[] = [];
  const context = {
    options: {logLevel: 'error', ...options},
    location: {directory},
    client: {session: {}, ...client},
    keymap: {
      layer: (make: () => {commands: typeof commands}) => {
        commands = make().commands;
      },
    },
    ui: {
      dialog: {
        select: async (opts: {options: Array<{title: string}>}) => {
          listed = opts.options.map(o => o.title.replace(/^\d+\. /, ''));
          return undefined;
        },
      },
      toast: {show: () => {}},
      router: {
        register: () => () => {},
        current: () => ({type: 'session', sessionID: SESSION}),
      },
    },
    data: {
      on: (type: string, handler: (event: unknown) => void) => {
        const set = handlers.get(type) ?? new Set();
        handlers.set(type, set.add(handler));
        return () => set.delete(handler);
      },
    },
    attention: {notify: async () => ({})},
  };
  return {
    setup: () =>
      GoalTuiPluginV2.setup(
        context as unknown as Parameters<typeof GoalTuiPluginV2.setup>[0],
      ),
    goals: async () => {
      await commands.find(c => c.id === 'fixate-on.focus')!.run();
      return listed;
    },
    emit: (type: string, event: unknown = {}) => {
      for (const handler of handlers.get(type) ?? []) handler(event);
    },
    listeners: () => [...handlers.values()].reduce((n, s) => n + s.size, 0),
  };
}

describe('2.x companion', () => {
  test('reads the reported root, not the default one', async () => {
    const dir = workspace();
    await writeSessionState(dir, SESSION, goalState('decoy'));
    await writeSessionState(dir, SESSION, goalState('real'), 'custom');
    const {client} = rpcClient(async () => ({stateRoot: join(dir, 'custom')}));
    const host = companionHost(dir, client);
    const dispose = await host.setup();
    try {
      expect(await host.goals()).toEqual(['real']);
    } finally {
      dispose();
    }
    expect(host.listeners()).toBe(0);
  });

  test("the companion's own stateRoot option outranks the report", async () => {
    const dir = workspace();
    await writeSessionState(dir, SESSION, goalState('mine'), 'mine');
    await writeSessionState(dir, SESSION, goalState('theirs'), 'custom');
    const {client, calls} = rpcClient(async () => ({
      stateRoot: join(dir, 'custom'),
    }));
    const host = companionHost(dir, client, {stateRoot: 'mine'});
    const dispose = await host.setup();
    try {
      expect(await host.goals()).toEqual(['mine']);
      expect(calls).toEqual([]);
    } finally {
      dispose();
    }
  });

  test.each(['plugin.updated', 'server.connected', GOAL_STATE_ROOT_CHANGED])(
    '%s moves the companion to a newly reported root and drops the old goals',
    async event => {
      const dir = workspace();
      await writeSessionState(dir, SESSION, goalState('before'), 'a');
      await writeSessionState(dir, SESSION, goalState('after'), 'b');
      let root = 'a';
      const {client, calls} = rpcClient(async () => ({
        stateRoot: join(dir, root),
      }));
      const host = companionHost(dir, client);
      const dispose = await host.setup();
      try {
        expect(await host.goals()).toEqual(['before']);
        const asked = calls.length;
        root = 'b';
        host.emit(event);
        await waitFor(() => calls.length > asked, 'the companion to re-ask');
        await waitFor(
          async () => (await host.goals()).join() === 'after',
          'the new root to replace the old one',
        );
      } finally {
        dispose();
      }
    },
  );
});

test('a late answer naming the fallback root is not a move', async () => {
  const dir = workspace();
  await writeSessionState(dir, SESSION, goalState('disk'));
  let up = false;
  const {client, calls} = rpcClient(async () =>
    up ? {stateRoot: resolveStateRoot(dir)} : unavailable(),
  );
  const host = companionHost(dir, client);
  const dispose = await host.setup();
  try {
    expect((await host.goals()).length).toBe(1);
    // A goal known only from a live event, as another root's session would be.
    host.emit('session.tool.success', {
      data: {
        metadata: encodeGoalToolMetadata([
          {
            kind: 'create',
            sessionID: SESSION,
            timestamp: 1,
            snapshot: liveSnapshot('live'),
          },
        ]),
      },
    });
    const before = await host.goals();
    expect(before).toEqual(['disk', 'live']);
    up = true;
    const asked = calls.length;
    host.emit('plugin.updated');
    await waitFor(() => calls.length > asked, 'the companion to re-ask');
    await new Promise(done => setTimeout(done, 0));
    expect(await host.goals()).toEqual(before);
  } finally {
    dispose();
  }
}, 20_000);

test('a real move keeps goals known only from live events', async () => {
  const dir = workspace();
  await writeSessionState(dir, SESSION, goalState('before'), 'a');
  await writeSessionState(dir, SESSION, goalState('after'), 'b');
  let root = 'a';
  const {client} = rpcClient(async () => ({stateRoot: join(dir, root)}));
  const host = companionHost(dir, client);
  const dispose = await host.setup();
  try {
    expect(await host.goals()).toEqual(['before']);
    host.emit('session.tool.success', {
      data: {
        metadata: encodeGoalToolMetadata([
          {
            kind: 'create',
            sessionID: SESSION,
            timestamp: 1,
            snapshot: liveSnapshot('live'),
          },
        ]),
      },
    });
    root = 'b';
    host.emit(GOAL_STATE_ROOT_CHANGED);
    await waitFor(
      async () => (await host.goals()).sort().join() === 'after,live',
      'the disk goals alone to be replaced',
    );
  } finally {
    dispose();
  }
});

test('a loop stopped mid-read applies nothing from the root it left', async () => {
  const dir = workspace();
  await writeSessionState(dir, SESSION, goalState('first'));
  const store = createTuiStateStore();
  const events: string[] = [];
  const loop = createDiskRefreshLoop({
    directory: dir,
    stateRoot: '.opencode/goals',
    store,
    intervalMs: 60_000,
    onEvent: e => events.push(e.kind),
  });
  await loop.tick(); // silent baseline
  await writeSessionState(dir, SESSION, goalState('second'));
  const inFlight = loop.tick();
  loop.stop();
  await inFlight;
  expect(events).toEqual([]);
  expect(store.getAllSnapshots()).toEqual([]);
});

describe('receipt recovery location', () => {
  test.each([
    ['the session location', {directory: '/session'}, '/session'],
    ['the workspace when the session is unknown', undefined, '/workspace'],
  ])('uses %s', async (_l, location, expected) => {
    const asked: unknown[] = [];
    const dispose = wireGoalCommandOutput(
      {
        client: {
          rpc: () => ({
            latest: async (_input, options) => {
              asked.push(options);
              return null;
            },
          }),
        },
        location: {directory: '/workspace'},
        data: {
          on: () => () => {},
          session: {get: () => (location ? {location} : undefined)},
        },
        ui: {
          router: {current: () => ({type: 'session', sessionID: SESSION})},
          toast: {show: () => {}},
        },
      },
      () => {},
    );
    dispose();
    expect(asked).toEqual([{location: {directory: expected}}]);
  });
});
