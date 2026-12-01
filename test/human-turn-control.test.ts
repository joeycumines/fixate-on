import {expect, test} from 'bun:test';
import {createIdleStateFixture, idleAssistant} from './idle-state-fixture.ts';
import type {PendingIntent} from '../src/state-machine.ts';
import {createGoalWorkScope} from '../src/goal-work-scope.ts';
import {executeDecision} from '../src/hooks-decision.ts';
import {mapV2EventToHandlers} from '../src/plugin-v2-event-bridge.ts';
import {createRecentKickoffTextTracker} from '../src/plugin-v2-command.ts';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return {promise, resolve};
}

type Fixture = ReturnType<typeof createIdleStateFixture>;

async function steer(f: Fixture, text = 'Also check the empty-input case.') {
  await f.hooks['chat.message']!(
    {
      sessionID: f.session.sessionID,
      messageID: 'human-question',
    },
    {parts: [{type: 'text', text}]},
  );
}

function completionFixture() {
  const f = createIdleStateFixture();
  const assistant = idleAssistant(
    'completion-claim',
    'All requested work is complete.',
    200,
  );
  f.setMessages([assistant]);
  let pending: PendingIntent | null = {
    goalId: f.machine.state.goalId,
    revision: f.machine.currentRevision,
    runId: f.machine.state.runId,
    messageID: assistant.id!,
    toolCallID: 'complete-call',
    targetStatus: 'complete',
    evidence: 'The requested work is complete.',
    createdAt: Date.now(),
  };
  f.session.getPendingIntent = () => pending;
  f.session.setPendingIntent = (_id, value) => {
    pending = value;
  };
  const removed: string[] = [];
  f.session.removeGoal = async id => {
    removed.push(id);
  };
  f.deps.completionGate = {
    captureIdentity: async () => ({candidate: 'head', fingerprint: 'diff'}),
    runVerifier: async ({goal, candidateIdentity}) => ({
      checkPath: 'judge',
      verdict: {
        schema_version: 1,
        task_id: goal.goalId,
        state: 'COMPLETE',
        candidate: candidateIdentity.candidate,
        fingerprint: candidateIdentity.fingerprint,
        outstanding: [],
        evidence: ['The earlier claim has no outstanding work.'],
      },
    }),
    recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
  };
  return {...f, removed};
}

for (const boundary of ['identity', 'verifier', 'claim persistence'] as const) {
  test(`ordinary input cancels completion at ${boundary}`, async () => {
    const f = completionFixture();
    const entered = deferred();
    const release = deferred();
    const hold = async () => {
      entered.resolve();
      await release.promise;
    };
    if (boundary === 'identity') {
      const original = f.deps.completionGate!.captureIdentity!;
      f.deps.completionGate!.captureIdentity = async cwd => {
        await hold();
        return original(cwd);
      };
    } else if (boundary === 'verifier') {
      const original = f.deps.completionGate!.runVerifier;
      f.deps.completionGate!.runVerifier = async args => {
        await hold();
        return original(args);
      };
    } else {
      const original = f.machine.mutate.bind(f.machine);
      f.machine.mutate = async (fn, options) => {
        const result = await original(fn, options);
        if (options.detail.startsWith('Recorded claim ')) await hold();
        return result;
      };
    }
    const idle = f.idle();
    try {
      await entered.promise;
      await steer(f);
    } finally {
      release.resolve();
    }
    await idle;
    expect(f.machine.state.status).toBe('active');
    expect(f.machine.state.stopReason).toBe('');
    expect(f.removed).toHaveLength(0);
    expect(f.prompts).toHaveLength(0);
    expect(f.session.getPendingIntent(f.machine.state.goalId)).toBeNull();
    if (boundary !== 'claim persistence')
      expect(f.machine.state.claims).toHaveLength(0);
  });
}

test("a stale verifier cannot discard the new turn's intent", async () => {
  const f = completionFixture();
  const entered = deferred();
  const release = deferred();
  const original = f.deps.completionGate!.runVerifier;
  f.deps.completionGate!.runVerifier = async args => {
    entered.resolve();
    await release.promise;
    return original(args);
  };
  const idle = f.idle();
  await entered.promise;
  await steer(f);
  const newer: PendingIntent = {
    goalId: f.machine.state.goalId,
    runId: f.machine.state.runId,
    revision: f.machine.currentRevision,
    messageID: 'newer-reply',
    toolCallID: 'newer-claim',
    targetStatus: 'blocked',
    evidence: 'Need the missing input.',
    createdAt: Date.now(),
  };
  f.session.setPendingIntent(f.machine.state.goalId, newer);
  release.resolve();
  await idle;
  expect(f.session.getPendingIntent(f.machine.state.goalId)).toBe(newer);
  expect(f.machine.state.status).toBe('active');
  expect(f.removed).toHaveLength(0);
});

for (const approved of [true, false]) {
  test(`ordinary input invalidates legacy judge ${approved ? 'approval' : 'rejection'}`, async () => {
    const f = completionFixture();
    f.deps.completionGate = null;
    f.deps.completionJudge = async () => {
      await steer(f);
      return {approved, reason: 'An answer about the earlier claim.'};
    };
    await f.idle();
    expect(f.machine.state.status).toBe('active');
    expect(f.machine.state.stopReason).toBe('');
    expect(f.machine.state.claims).toHaveLength(0);
    expect(f.removed).toHaveLength(0);
  });
}

test('an idle transcript already in flight cannot drive over a human message', async () => {
  const f = createIdleStateFixture();
  const entered = deferred();
  const reply = deferred<unknown[]>();
  f.deps.sessionApi.messages = async () => {
    entered.resolve();
    return reply.promise;
  };
  const idle = f.idle();
  await entered.promise;
  await steer(f);
  reply.resolve([
    idleAssistant('earlier-reply', 'Productive work on the goal.', 200),
  ]);
  await idle;
  expect(f.machine.state.status).toBe('active');
  expect(f.machine.state.turnCount).toBe(1);
  expect(f.prompts).toHaveLength(0);
});

test('human input cancels a continuation after its preparation was awaited', async () => {
  const f = createIdleStateFixture();
  f.setMessages([
    idleAssistant('prior-reply', 'Productive work on the goal.', 200),
  ]);
  const entered = deferred();
  const release = deferred();
  const original = f.machine.mutate.bind(f.machine);
  f.machine.mutate = async (fn, options) => {
    const result = await original(fn, options);
    if (options.detail === 'Incremented turn count') {
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  const idle = f.idle();
  await entered.promise;
  await steer(f);
  release.resolve();
  await idle;
  expect(f.machine.state.status).toBe('active');
  expect(f.prompts).toHaveLength(0);
});

for (const operation of ['mutate', 'transition'] as const) {
  test(`a work scope cannot adopt an interruption during ${operation} persistence`, async () => {
    const f = createIdleStateFixture();
    const entered = deferred();
    const release = deferred();
    // Keep the real operation/result and hold only its asynchronous return.
    const original = f.machine[operation].bind(f.machine);
    if (operation === 'mutate') {
      f.machine.mutate = async (...args) => {
        const result = await (original as typeof f.machine.mutate)(...args);
        entered.resolve();
        await release.promise;
        return result;
      };
    } else {
      f.machine.transition = async (...args) => {
        const result = await (original as typeof f.machine.transition)(...args);
        entered.resolve();
        await release.promise;
        return result;
      };
    }
    const scope = createGoalWorkScope(
      f.session.sessionID,
      f.session,
      f.machine,
      f.deps,
    );
    const work =
      operation === 'mutate'
        ? scope.mutate(
            g => {
              g.lastStatus = 'Preparing work';
            },
            {source: 'idle-handler', detail: 'Prepare work'},
          )
        : scope.transition('paused', {
            source: 'idle-handler',
            stopReason: 'no progress',
          });
    await entered.promise;
    await steer(f);
    release.resolve();
    expect(await work).toBe(false);
    expect(scope.current()).toBe(false);
    expect(() => scope.assertCurrent()).toThrow('Goal work was superseded');
  });
}

for (const delivery of ['inbox', 'admitted'] as const) {
  test(`ordinary v2 ${delivery} steering does not interrupt the host`, async () => {
    const f = createIdleStateFixture();
    f.runtime.promptInFlightSessions.add(f.session.sessionID);
    let aborts = 0;
    f.deps.sessionApi.abort = async () => {
      aborts++;
    };
    const text = 'Please include the missing migration.';
    const event =
      delivery === 'inbox'
        ? {
            type: 'session.inbox.enqueued',
            data: {
              sessionID: f.session.sessionID,
              inboxID: 'human-question',
              item: {type: 'user', payload: {text}, delivery: 'steer'},
            },
          }
        : {
            type: 'session.input.admitted',
            data: {
              sessionID: f.session.sessionID,
              inputID: 'human-question',
              input: {type: 'user', data: {text}},
            },
          };
    await mapV2EventToHandlers(event, {
      ctx: {},
      hooks: f.hooks,
      idleStateBySession: new Map(),
      lastObservedTurnBySession: new Map(),
      recentKickoffTexts: createRecentKickoffTextTracker(),
      locationDirectory: undefined,
      isStopped: () => false,
      stopSignal: new Promise<void>(() => {}),
    });
    await Promise.resolve();
    expect(f.runtime.userInterventions.has(f.session.sessionID)).toBe(true);
    expect(aborts).toBe(0);
    expect(f.machine.state.status).toBe('active');
    f.runtime.promptInFlightSessions.delete(f.session.sessionID);
    f.setMessages([
      {id: 'human-question', role: 'user', parts: [{type: 'text', text}]},
      idleAssistant(
        'human-answer',
        'I will include the missing migration.',
        200,
        {
          parentID: 'human-question',
        },
      ),
    ]);
    await f.idle();
    expect(f.prompts).toHaveLength(1);
    // A genuine interruption still stops the goal. No event suppression masks it.
    await f.hooks.event!({
      type: 'session.execution.interrupted',
      sessionID: f.session.sessionID,
    });
    expect(f.machine.state.status).toBe('paused');
  });
}

test('a failed terminal transition cannot archive an unattestable goal', async () => {
  const f = completionFixture();
  f.machine.state.attestationFaults = 5;
  f.deps.completionGate!.runVerifier = async () => ({
    failure: {kind: 'judge-error', error: 'Unavailable'},
  });
  const original = f.machine.transition.bind(f.machine);
  let completionAttempts = 0;
  f.machine.transition = async (target, options) => {
    if (target === 'complete') {
      completionAttempts++;
      return {ok: false, error: 'The transition was superseded'};
    }
    return original(target, options);
  };
  await f.idle();
  expect(completionAttempts).toBe(1);
  expect(f.machine.state.status).toBe('active');
  expect(f.removed).toHaveLength(0);
  expect(f.announcements).toHaveLength(0);
});

test('a wrap-up loses ownership when a human interrupts its persisted pause', async () => {
  const f = createIdleStateFixture();
  const original = f.machine.transition.bind(f.machine);
  f.machine.transition = async (...args) => {
    const result = await original(...args);
    await steer(f);
    return result;
  };
  await executeDecision(
    {type: 'stop', reason: 'no progress'},
    f.session.sessionID,
    f.session,
    f.machine,
    f.deps,
  );
  expect(f.prompts).toHaveLength(0);
});

test('a failed persistence fence prevents archival and sequence promotion', async () => {
  const f = completionFixture();
  let promotions = 0;
  f.session.persist = async () => false;
  f.session.isOrdered = () => true;
  f.session.autoPromote = async () => {
    promotions++;
  };
  await f.idle();
  expect(f.machine.state.status).toBe('complete');
  expect(f.removed).toHaveLength(0);
  expect(promotions).toBe(0);
});
