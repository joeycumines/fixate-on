import {expect, spyOn, test} from 'bun:test';
import {createV2ClientShim} from '../src/plugin-v2.ts';
import {
  createChildSessionJudge,
  createChildSessionVerifier,
} from '../src/child-session-verifier.ts';
import {createGoalState} from '../src/state-machine.ts';

function host(remove: () => Promise<unknown>) {
  let removes = 0;
  const ctx = {
    agent: {get: async () => ({id: 'goal-verify', permissions: []})},
    session: {
      get: async ({sessionID}: {sessionID: string}) => ({
        id: sessionID,
        location: {directory: '/fixture'},
        permissions: [],
      }),
      create: async (): Promise<unknown> => ({id: 'orphan'}),
      prompt: async () => {
        throw new Error('Unexpected prompt');
      },
      remove: async () => {
        removes++;
        return remove();
      },
    },
  };
  const goal = createGoalState('parent', 'Verify', {goalId: 'goal'});
  const shim = createV2ClientShim(ctx as never, {bySession: new Map()});
  return {
    ctx,
    count: () => removes,
    shim,
    // Force the parent-bound creation path when specifically testing the v2
    // shim's parent-stripping orphan-cleanup guard.
    parentBoundShim: {
      ...shim,
      sessionCapabilities: {
        ...shim.sessionCapabilities,
        detachedVerifierSession: false,
      },
    },
    input: {
      goal,
      taskId: goal.goalId,
      latestText: 'Done',
      cwd: '/fixture',
      candidateIdentity: {candidate: 'candidate', fingerprint: 'fingerprint'},
    },
  };
}

for (const envelope of [false, true]) {
  test(`a parent-stripping host retains ${envelope ? 'enveloped' : 'thrown'} orphan cleanup failure`, async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fixture = host(async () => {
        const error = new Error('Controlled deletion storage failure');
        if (envelope) return {error};
        throw error;
      });
      await expect(
        createChildSessionVerifier(fixture.parentBoundShim)(fixture.input),
      ).rejects.toThrow('child-session cleanup failed (child orphan):');
      expect(fixture.count()).toBe(1);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain(
        'Controlled deletion storage failure',
      );
    } finally {
      log.mockRestore();
    }
  });
}

test('late orphan cleanup failure remains observable after the verifier deadline', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const fixture = host(async () => {
      throw new Error('Late storage failure');
    });
    let created!: (value: unknown) => void;
    fixture.ctx.session.create = () =>
      new Promise(resolve => {
        created = resolve;
      });
    await expect(
      createChildSessionVerifier(fixture.parentBoundShim, {timeoutMs: 10})(
        fixture.input,
      ),
    ).rejects.toThrow('timed out');
    expect(fixture.count()).toBe(0);
    created({id: 'orphan'});
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fixture.count()).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain(
      'child-session cleanup failed (child orphan): Late storage failure',
    );
  } finally {
    log.mockRestore();
  }
});

test('a typed missing receipt for the orphan does not invent a cleanup failure', async () => {
  const fixture = host(async () => {
    throw {_tag: 'Session.NotFoundError', sessionID: 'orphan'};
  });
  const error = await createChildSessionVerifier(fixture.parentBoundShim)(
    fixture.input,
  ).catch(error => error);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain('parent-bound session creation unsupported');
  expect(error.message).not.toContain('cleanup failed');
  expect(fixture.count()).toBe(1);
});

test('v2 verifier creates a detached session without parentID so host does not wake parent on completion', async () => {
  const createPayloads: Array<Record<string, unknown>> = [];
  let removedID: string | undefined;
  let updatedID: string | undefined;
  let promptHookHandler:
    ((event: {sessionID: string}) => Promise<void>) | undefined;
  const ctx = {
    agent: {get: async () => ({id: 'goal-verify', permissions: []})},
    session: {
      get: async ({sessionID}: {sessionID: string}) => ({
        id: sessionID,
        agent: sessionID === 'verifier-1' ? 'goal-verify' : 'Takumi',
        location: {directory: '/fixture'},
        permissions: [],
      }),
      create: async (payload: Record<string, unknown>) => {
        createPayloads.push(payload);
        return {id: 'verifier-1', location: payload.location};
      },
      switchAgent: async () => ({}),
      update: async ({sessionID}: {sessionID: string}) => {
        updatedID = sessionID;
        return {};
      },
      hook: async (
        name: string,
        handler: (event: {sessionID: string}) => Promise<void>,
      ) => {
        if (name === 'prompt') promptHookHandler = handler;
        return {dispose: async () => {}};
      },
      prompt: async ({sessionID}: {sessionID: string}) => {
        await promptHookHandler?.({sessionID});
        return {
          parts: [
            {
              type: 'text',
              text: JSON.stringify({
                schema_version: 1,
                task_id: 'goal',
                state: 'COMPLETE',
                candidate: 'candidate',
                fingerprint: 'fingerprint',
                outstanding: [],
                evidence: ['checked workspace'],
              }),
            },
          ],
        };
      },
      remove: async ({sessionID}: {sessionID: string}) => {
        removedID = sessionID;
        return {};
      },
    },
  };
  const shim = createV2ClientShim(ctx as never, {bySession: new Map()});
  const goal = createGoalState('parent', 'Verify', {goalId: 'goal'});
  const verdict = await createChildSessionVerifier(shim)({
    goal,
    taskId: goal.goalId,
    latestText: 'Done',
    cwd: '/fixture',
    candidateIdentity: {candidate: 'candidate', fingerprint: 'fingerprint'},
  });
  expect(verdict.state).toBe('COMPLETE');
  expect(createPayloads).toHaveLength(1);
  expect('parentID' in createPayloads[0]).toBe(false);
  expect(createPayloads[0].location).toEqual({directory: '/fixture'});
  expect(Array.isArray(createPayloads[0].permissions)).toBe(true);
  expect(updatedID).toBe('verifier-1');
  expect(removedID).toBe('verifier-1');
});

test('v2 judge creates a detached session inheriting parent location without parentID', async () => {
  const createPayloads: Array<Record<string, unknown>> = [];
  let promptHookHandler:
    ((event: {sessionID: string}) => Promise<void>) | undefined;
  const ctx = {
    agent: {get: async () => ({id: 'goal-verify', permissions: []})},
    session: {
      get: async ({sessionID}: {sessionID: string}) => ({
        id: sessionID,
        agent: sessionID === 'judge-1' ? 'goal-verify' : 'Takumi',
        location: {directory: '/parent-dir'},
        permissions: [],
      }),
      create: async (payload: Record<string, unknown>) => {
        createPayloads.push(payload);
        return {id: 'judge-1', location: payload.location};
      },
      switchAgent: async () => ({}),
      update: async () => ({}),
      hook: async (
        name: string,
        handler: (event: {sessionID: string}) => Promise<void>,
      ) => {
        if (name === 'prompt') promptHookHandler = handler;
        return {dispose: async () => {}};
      },
      prompt: async ({sessionID}: {sessionID: string}) => {
        await promptHookHandler?.({sessionID});
        return {parts: [{type: 'text', text: '[judge:approved]'}]};
      },
      remove: async () => ({}),
    },
  };
  const shim = createV2ClientShim(ctx as never, {bySession: new Map()});
  const goal = createGoalState('parent', 'Verify', {goalId: 'goal'});
  const verdict = await createChildSessionJudge(shim)({
    goal,
    sessionID: 'parent',
    latestText: 'Done',
  });
  expect(verdict.approved).toBe(true);
  expect(createPayloads).toHaveLength(1);
  expect('parentID' in createPayloads[0]).toBe(false);
  expect(createPayloads[0].location).toEqual({directory: '/parent-dir'});
});

test('detached v2 verifier cleans up late-created session after timeout and surfaces cleanup failure', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const fixture = host(async () => {
      throw new Error('Detached late storage failure');
    });
    let created!: (value: unknown) => void;
    fixture.ctx.session.create = () =>
      new Promise(resolve => {
        created = resolve;
      });
    // Use the default detached shim (detachedVerifierSession: true).
    expect(fixture.shim.sessionCapabilities.detachedVerifierSession).toBe(true);
    await expect(
      createChildSessionVerifier(fixture.shim, {timeoutMs: 10})(fixture.input),
    ).rejects.toThrow('timed out');
    expect(fixture.count()).toBe(0);
    created({id: 'detached-orphan'});
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fixture.count()).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('Detached late storage failure');
  } finally {
    log.mockRestore();
  }
});

test('detached v2 verifier archives ephemeral session before prompt and inherits parent model unless agent overrides it', async () => {
  for (const agentHasModel of [false, true]) {
    const createPayloads: Array<Record<string, unknown>> = [];
    const updatePayloads: Array<Record<string, unknown>> = [];
    const callOrder: string[] = [];
    let promptHookHandler:
      ((event: {sessionID: string}) => Promise<void>) | undefined;
    const ctx = {
      agent: {
        get: async () => ({
          id: 'goal-verify',
          permissions: [],
          ...(agentHasModel
            ? {model: {providerID: 'openrouter', id: 'custom-verifier:free'}}
            : {}),
        }),
      },
      session: {
        get: async ({sessionID}: {sessionID: string}) => ({
          id: sessionID,
          agent: sessionID === 'verifier-m' ? 'goal-verify' : 'Takumi',
          // Empty location object must NOT mask directory fallback!
          location: sessionID === 'parent' ? {} : {directory: '/fixture'},
          directory: '/fixture',
          ...(sessionID === 'parent'
            ? {
                model: {
                  providerID: 'openrouter',
                  id: 'stealth/tinsel-alpha',
                  variant: 'fast',
                },
              }
            : {}),
          permissions: [],
        }),
        create: async (payload: Record<string, unknown>) => {
          callOrder.push('create');
          createPayloads.push(payload);
          return {id: 'verifier-m', location: payload.location};
        },
        switchAgent: async () => ({}),
        update: async (payload: Record<string, unknown>) => {
          if (payload.archived === true) callOrder.push('archive');
          updatePayloads.push(payload);
          return {};
        },
        hook: async (
          name: string,
          handler: (event: {sessionID: string}) => Promise<void>,
        ) => {
          if (name === 'prompt') promptHookHandler = handler;
          return {dispose: async () => {}};
        },
        prompt: async ({sessionID}: {sessionID: string}) => {
          await promptHookHandler?.({sessionID});
          callOrder.push('llm-run');
          return {
            parts: [
              {
                type: 'text',
                text: JSON.stringify({
                  schema_version: 1,
                  task_id: 'goal',
                  state: 'COMPLETE',
                  outstanding: [],
                  evidence: ['checked'],
                }),
              },
            ],
          };
        },
        remove: async () => {
          callOrder.push('remove');
          return {};
        },
      },
    };
    const shim = createV2ClientShim(ctx as never, {bySession: new Map()});
    const goal = createGoalState('parent', 'Verify', {goalId: 'goal'});
    const verdict = await createChildSessionVerifier(shim)({
      goal,
      taskId: goal.goalId,
      latestText: 'Done',
      cwd: '/fixture',
      candidateIdentity: {candidate: 'c1', fingerprint: 'f1'},
    });
    expect(verdict.state).toBe('COMPLETE');
    expect(updatePayloads.some(p => p.archived === true)).toBe(true);
    expect(callOrder.indexOf('archive')).toBeGreaterThan(
      callOrder.indexOf('create'),
    );
    expect(callOrder.indexOf('archive')).toBeLessThan(
      callOrder.indexOf('llm-run'),
    );
    if (agentHasModel) {
      expect(createPayloads[0].model).toBeUndefined();
    } else {
      expect(createPayloads[0].model).toEqual({
        providerID: 'openrouter',
        id: 'stealth/tinsel-alpha',
        variant: 'fast',
      });
    }
  }
});

test('detached v2 judge ignores empty parent location:{} and falls back to parent directory or goal executionContext.cwd', async () => {
  for (const mode of ['directory', 'cwd'] as const) {
    const createPayloads: Array<Record<string, unknown>> = [];
    let promptHookHandler:
      ((event: {sessionID: string}) => Promise<void>) | undefined;
    const ctx = {
      agent: {get: async () => ({id: 'goal-verify', permissions: []})},
      session: {
        get: async ({sessionID}: {sessionID: string}) => ({
          id: sessionID,
          agent: sessionID === 'judge-loc' ? 'goal-verify' : 'Takumi',
          location: {},
          ...(mode === 'directory' ? {directory: '/from-parent-dir'} : {}),
          permissions: [],
        }),
        create: async (payload: Record<string, unknown>) => {
          createPayloads.push(payload);
          return {id: 'judge-loc', location: payload.location};
        },
        switchAgent: async () => ({}),
        update: async () => ({}),
        hook: async (
          name: string,
          handler: (event: {sessionID: string}) => Promise<void>,
        ) => {
          if (name === 'prompt') promptHookHandler = handler;
          return {dispose: async () => {}};
        },
        prompt: async ({sessionID}: {sessionID: string}) => {
          await promptHookHandler?.({sessionID});
          return {parts: [{type: 'text', text: '[judge:approved]'}]};
        },
        remove: async () => ({}),
      },
    };
    const shim = createV2ClientShim(ctx as never, {bySession: new Map()});
    const goal = {
      ...createGoalState('parent', 'Verify', {goalId: 'goal'}),
      executionContext: {
        agent: 'Takumi',
        model: '',
        provider: '',
        cwd: '/from-goal-cwd',
      },
    };
    const verdict = await createChildSessionJudge(shim)({
      goal,
      sessionID: 'parent',
      latestText: 'Done',
    });
    expect(verdict.approved).toBe(true);
    expect(createPayloads[0].location).toEqual({
      directory: mode === 'directory' ? '/from-parent-dir' : '/from-goal-cwd',
    });
  }
});

test('v2 shim disables detachedVerifierSession when session.remove is absent', () => {
  const ctx = {
    agent: {get: async () => ({id: 'goal-verify', permissions: []})},
    session: {
      get: async () => ({id: 'parent', location: {directory: '/fixture'}}),
      create: async () => ({id: 'child'}),
      prompt: async () => ({parts: []}),
    },
  };
  const shim = createV2ClientShim(ctx as never, {bySession: new Map()});
  expect(shim.sessionCapabilities.deleteSession).toBe(false);
  expect(shim.sessionCapabilities.detachedVerifierSession).toBe(false);
});
