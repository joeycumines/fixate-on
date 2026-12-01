import {expect, test} from 'bun:test';
import {createV2ClientShim} from '../src/plugin-v2.ts';
import {createOpenCodeSessionApi} from '../src/session-api.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return {promise, resolve};
}

const input = {
  agent: 'build',
  parts: [{type: 'text', text: 'Continue working.', synthetic: true}],
};

for (const preferredShape of ['flat', 'legacy'] as const) {
  test(`${preferredShape}: steering during v2 agent selection prevents continuation admission`, async () => {
    const selecting = deferred();
    const selected = deferred();
    const admissions: unknown[] = [];
    const switches: unknown[] = [];
    const shim = createV2ClientShim(
      {
        session: {
          switchAgent: async (request: unknown) => {
            switches.push(request);
            selecting.resolve();
            await selected.promise;
          },
          synthetic: async (request: unknown) => {
            admissions.push(request);
            return {id: 'admitted'};
          },
        },
      } as never,
      {bySession: new Map()},
    );
    const api = createOpenCodeSessionApi(shim, {preferredShape});
    let active = true;
    const stale = new Error('A human turn replaced the continuation.');
    const pending = api.promptAsync('session-1', input, {
      assertActive() {
        if (!active) throw stale;
      },
    });
    await selecting.promise;
    active = false;
    selected.resolve();
    await expect(pending).rejects.toBe(stale);
    expect(admissions).toEqual([]);
    expect(switches).toEqual([{sessionID: 'session-1', agent: 'build'}]);

    // The guard belongs to this call. Later work can use the same adapter, and
    // no callback or request option becomes part of the host's input payload.
    await expect(api.promptAsync('session-1', input)).resolves.toEqual({
      id: 'admitted',
    });
    expect(admissions).toEqual([
      {sessionID: 'session-1', text: 'Continue working.', agent: 'build'},
    ]);
  });

  test(`${preferredShape}: already stale work cannot switch the session agent`, async () => {
    const calls: string[] = [];
    const shim = createV2ClientShim(
      {
        session: {
          switchAgent: async () => {
            calls.push('switch');
          },
          synthetic: async () => {
            calls.push('synthetic');
          },
        },
      } as never,
      {bySession: new Map()},
    );
    const api = createOpenCodeSessionApi(shim, {preferredShape});
    const stale = new Error('This continuation is no longer current.');
    await expect(
      api.promptAsync('session-1', input, {
        assertActive() {
          throw stale;
        },
      }),
    ).rejects.toBe(stale);
    expect(calls).toEqual([]);
  });

  test(`${preferredShape}: a v1 SDK receives no unadvertised callback option`, async () => {
    const calls: unknown[][] = [];
    const api = createOpenCodeSessionApi(
      {
        session: {
          promptAsync: async (...args: unknown[]) => {
            calls.push(args);
            return {data: {id: 'admitted'}};
          },
        },
      },
      {preferredShape},
    );
    let active = true;
    const options = {
      assertActive() {
        if (!active) throw new Error('Cancelled');
      },
    };
    await expect(api.promptAsync('session-1', input, options)).resolves.toEqual(
      {id: 'admitted'},
    );
    expect(calls).toEqual([
      [
        preferredShape === 'flat'
          ? {sessionID: 'session-1', ...input}
          : {path: {id: 'session-1'}, body: input},
      ],
    ]);
    active = false;
    await expect(api.promptAsync('session-1', input, options)).rejects.toThrow(
      'Cancelled',
    );
    expect(calls).toHaveLength(1);
  });
}

test('concurrent v2 prompts keep their ownership guards separate', async () => {
  const entered = [deferred(), deferred()];
  const selected = [deferred(), deferred()];
  const admissions: string[] = [];
  const shim = createV2ClientShim(
    {
      session: {
        switchAgent: async ({sessionID}: {sessionID: string}) => {
          const i = sessionID === 'first' ? 0 : 1;
          entered[i]!.resolve();
          await selected[i]!.promise;
        },
        synthetic: async ({sessionID}: {sessionID: string}) => {
          admissions.push(sessionID);
        },
      },
    } as never,
    {bySession: new Map()},
  );
  const api = createOpenCodeSessionApi(shim);
  let firstActive = true;
  const first = api.promptAsync('first', input, {
    assertActive() {
      if (!firstActive) throw new Error('First turn cancelled');
    },
  });
  const second = api.promptAsync('second', input, {assertActive() {}});
  await Promise.all(entered.map(x => x.promise));
  firstActive = false;
  selected[1]!.resolve();
  await second;
  selected[0]!.resolve();
  await expect(first).rejects.toThrow('First turn cancelled');
  expect(admissions).toEqual(['second']);
});
