import {handleCommandOutcome} from '../src/commands.ts';
import {expect, test} from 'bun:test';
import {createV2Activity} from '../src/plugin-v2-activity.ts';
import {createHooks} from '../src/hooks.ts';
import {runCompletionGate} from '../src/completion-gate-run.ts';
import {executeDecision} from '../src/hooks-decision.ts';
import {createLoopPolicy} from '../src/continuation-loop.ts';
import type {HookDeps, SessionContext} from '../src/hooks-types.ts';
import {
  SessionStateManager,
  createRuntimeState,
  DEFAULT_GOAL_OPTIONS,
} from '../src/session-state-manager.ts';
import type {PendingIntent} from '../src/state-machine.ts';

async function orderedSession() {
  const runtime = createRuntimeState();
  let persisted = true;
  // Empty state root disables file writes; the real lifecycle and focus logic
  // still run, including the focus change performed by goal removal.
  const manager = new SessionStateManager(
    runtime,
    async () => persisted,
    '',
    undefined,
    new Map(),
    async () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    DEFAULT_GOAL_OPTIONS,
    async () => {},
  );
  const sessionID = 'completion-sequence';
  const first = manager.createGoal(sessionID, 'First objective', {})!;
  const second = manager.createGoal(sessionID, 'Second objective', {})!;
  const third = manager.createGoal(sessionID, 'Third objective', {})!;
  for (const machine of [second, third]) {
    await machine.transition('paused', {
      source: 'slash-command',
      stopReason: 'queued',
    });
  }
  runtime.focusedGoalId.set(sessionID, first.state.goalId);
  manager.addOrderedSession(sessionID);
  let pending: PendingIntent | null = null;
  const session: SessionContext = {
    sessionID,
    getMachine: () => manager.getMachine(sessionID),
    listMachines: () => runtime.sessionGoals.get(sessionID) ?? [],
    listActiveGoals: () => manager.listActiveGoals(sessionID),
    listArchivedResults: () => manager.listArchivedResults(sessionID),
    createGoal: (objective, options) =>
      manager.createGoal(sessionID, objective, options),
    replaceGoals: (objective, options) =>
      manager.replaceGoals(sessionID, objective, options),
    removeGoal: (id, source) => manager.removeGoal(sessionID, id, source),
    clearSession: () => manager.clearSession(sessionID),
    focusGoal: id => manager.focusGoal(sessionID, id),
    addOrderedSession: () => manager.addOrderedSession(sessionID),
    isOrdered: () => runtime.sessionOrdered.has(sessionID),
    setPendingIntent: (_id, value) => {
      pending = value;
    },
    getPendingIntent: () => pending,
    getAllPendingIntents: () => (pending ? [pending] : []),
    persist: () => manager.persist(sessionID),
    autoPromote: async predecessor => {
      await manager.autoPromote(sessionID, predecessor);
    },
    beginSettlement: receipt => manager.beginSettlement(receipt),
    recoverSettlements: () => manager.recoverSettlements(sessionID),
    completeSettlement: id => manager.completeSettlement(id),
  };
  const deps: HookDeps = {
    runtime,
    getSessionContext: () => session,
    getLoopPolicy: () => createLoopPolicy(),
    commandName: 'goal',
    logError: async () => {},
    sessionApi: {
      messages: async () => [],
      promptAsync: async () => ({}),
    },
    completionGate: {
      captureIdentity: async () => ({candidate: 'head', fingerprint: 'diff'}),
      runVerifier: async ({goal}) => ({
        verdict: {
          schema_version: 1,
          task_id: goal.goalId,
          state: 'COMPLETE',
          candidate: 'head',
          fingerprint: 'diff',
          outstanding: [],
          evidence: ['The first objective is complete.'],
        },
      }),
      recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
    },
  };
  return {
    runtime,
    manager,
    session,
    first,
    second,
    third,
    deps,
    failPersistence() {
      persisted = false;
    },
    repairPersistence() {
      persisted = true;
    },
  };
}

async function applyCompletion(f: Awaited<ReturnType<typeof orderedSession>>) {
  await runCompletionGate({
    goal: f.first.snapshot(),
    machine: f.first,
    session: f.session,
    sessionID: f.session.sessionID,
    deps: {...f.deps, completionGate: f.deps.completionGate!},
    triageReason: null,
    preRunAssistantID: f.first.state.lastAssistantMessageID,
    sendRecoveryPrompt: async () => {},
  });
}

for (const path of ['verifier', 'unattestable', 'legacy judge'] as const) {
  for (const overtaken of [false, true]) {
    test(`${path} completion promotes the next queued goal before removing the head${overtaken ? ' despite primary work during commit' : ''}`, async () => {
      const f = await orderedSession();
      if (overtaken) {
        const {begin, duringCommit} = watchActivity(f);
        duringCommit(begin);
      }
      if (path === 'unattestable') {
        await f.first.mutate(
          goal => {
            goal.attestationFaults = 5;
          },
          {source: 'idle-handler', detail: 'Previous attestation attempts'},
        );
        f.deps.completionGate!.runVerifier = async () => ({
          failure: {kind: 'judge-error', error: 'Unavailable'},
        });
      }
      if (path === 'legacy judge') {
        f.deps.completionGate = null;
        f.deps.completionJudge = async () => ({approved: true, reason: 'Done'});
        const intent: PendingIntent = {
          goalId: f.first.state.goalId,
          revision: f.first.currentRevision,
          runId: f.first.state.runId,
          messageID: '',
          toolCallID: 'complete',
          targetStatus: 'complete',
          evidence: 'The first objective is complete.',
          createdAt: Date.now(),
        };
        f.session.setPendingIntent(f.first.state.goalId, intent);
        await executeDecision(
          {type: 'apply-pending-intent', intent},
          f.session.sessionID,
          f.session,
          f.first,
          f.deps,
        );
      } else {
        await applyCompletion(f);
      }
      expect(f.first.state.status).toBe('complete');
      expect(f.session.listMachines!()).not.toContain(f.first);
      expect(f.second.state.status).toBe('active');
      expect(f.second.state.stopReason).toBe('');
      expect(f.third.state.status).toBe('paused');
      expect(f.third.state.stopReason).toBe('queued');
      expect(f.session.getMachine()).toBe(f.second);
      if (overtaken) expect(f.deps.idleGuard?.()).toBe(false);
      expect(
        f.session
          .listArchivedResults()
          .map(result => [result.goalId, result.state]),
      ).toEqual([[f.first.state.goalId, 'achieved']]);
    });
  }
}

test('replacing a waiting step stays queued until the current step completes', async () => {
  const f = await orderedSession();
  await f.session.focusGoal(f.second.state.goalId);
  const attached = await handleCommandOutcome(
    'Replacement with files',
    f.session,
    'goal',
    {hasAttachments: true},
  );
  expect(attached.ok).toBe(false);
  expect(attached.text).toContain('attachments');
  expect(f.session.listMachines!()).toEqual([f.first, f.second, f.third]);
  const outcome = await handleCommandOutcome(
    'Revised second --token-budget 1500',
    f.session,
  );
  expect(outcome.ok).toBe(true);
  expect(outcome.text).toContain('queued');
  expect(outcome.text).not.toContain('Start working');
  const replacement = f.session.getMachine()!;
  expect(replacement.state).toMatchObject({
    condition: 'Revised second',
    status: 'paused',
    stopReason: 'queued',
    tokenBudget: 1500,
  });
  expect(f.session.listMachines!()).toEqual([f.first, replacement, f.third]);
  expect(f.first.state.status).toBe('active');
  await applyCompletion(f);
  expect(f.session.listMachines!()).toEqual([replacement, f.third]);
  expect(f.session.getMachine()).toBe(replacement);
  expect(replacement.state.status).toBe('active');
  expect(f.third.state.stopReason).toBe('queued');
});

test('completing a replacement head advances the original sequence even after focus changes', async () => {
  const f = await orderedSession();
  const replacement = await f.session.replaceGoals(
    'Revised first objective',
    {},
  );
  await f.session.focusGoal(f.third.state.goalId);

  await applyCompletion({...f, first: replacement});

  expect(replacement.state.status).toBe('complete');
  expect(f.session.listMachines!()).toEqual([f.second, f.third]);
  expect(f.second.state.status).toBe('active');
  expect(f.third.state.stopReason).toBe('queued');
  expect(f.session.getMachine()).toBe(f.second);
});

test('failed completion persistence keeps the head and cannot promote the sequence', async () => {
  const f = await orderedSession();
  f.failPersistence();
  await applyCompletion(f);
  expect(f.first.state.status).toBe('complete');
  expect(f.session.listMachines!()).toContain(f.first);
  expect(f.second.state.status).toBe('paused');
  expect(f.third.state.status).toBe('paused');
  expect(f.session.getMachine()).toBe(f.first);
  const sent: unknown[] = [];
  f.deps.sessionApi.promptAsync = async (_sid, body) => {
    sent.push(body);
    return {};
  };
  f.runtime.threadToolsRegistered = true;
  const hooks = createHooks({...f.deps, idlePoller: false});
  const idle = () =>
    hooks.event!({type: 'session.idle', sessionID: f.session.sessionID});
  await idle();
  expect(f.session.listMachines!()).toContain(f.first);
  expect(sent).toHaveLength(0);
  f.repairPersistence();
  await idle();
  expect(f.session.listMachines!()).toEqual([f.second, f.third]);
  expect(f.session.getMachine()).toBe(f.second);
  expect(f.second.state.status).toBe('active');
  expect(f.third.state.stopReason).toBe('queued');
  expect(f.session.listArchivedResults().map(r => r.goalId)).toEqual([
    f.first.state.goalId,
  ]);
  expect(f.manager.getUnconvergedSettlements()).toHaveLength(0);
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent[0])).toContain('Second objective');
});

for (const focus of ['second', 'third'] as const) {
  test(`viewing the ${focus} goal does not change which successor runs`, async () => {
    const f = await orderedSession();
    await f.session.focusGoal(f[focus].state.goalId);
    expect(f.session.getMachine()).toBe(f[focus]);
    await f.first.mutate(
      g => {
        g.lastAssistantMessageID = 'head-finished';
      },
      {
        source: 'idle-handler',
        detail: 'Head reported completion',
      },
    );
    await applyCompletion(f);
    expect(f.first.state.status).toBe('complete');
    expect(f.session.listMachines!()).not.toContain(f.first);
    expect(f.second.state.status).toBe('active');
    expect(f.second.state.lastTriagedAssistantMessageID).toBe('head-finished');
    expect(f.third.state.stopReason).toBe('queued');
    expect(f.session.getMachine()).toBe(f.second);
    expect(
      await f.manager.autoPromote(f.session.sessionID, f.first),
    ).toBeNull();
  });
}

function watchActivity(f: Awaited<ReturnType<typeof orderedSession>>) {
  const id = f.session.sessionID;
  const activity = createV2Activity(f.runtime, undefined);
  f.deps.idleGuard = activity.idle(id);
  const begin = () => activity.primary(id);
  const duringCommit = (run: () => Promise<unknown>) => {
    const save = f.manager.persistFn;
    f.manager.persistFn = async (...args) => {
      const saved = await save(...args);
      if (f.first.isTerminal()) {
        f.manager.persistFn = save;
        await run();
      }
      return saved;
    };
  };
  return {begin, duringCommit};
}

for (const overtaken of [false, true]) {
  test(`the idle that completes a sequence starts just its successor${overtaken ? ' only after newer primary work finishes' : ''}`, async () => {
    const f = await orderedSession();
    const {sessionID} = f.session;
    const {begin, duringCommit} = watchActivity(f);
    let primary: Promise<void> | undefined;
    if (overtaken)
      duringCommit(async () => {
        primary = begin();
      });
    f.runtime.threadToolsRegistered = true;
    f.deps.idlePoller = false;
    const sent: string[] = [];
    f.deps.sessionApi.messages = async () => [
      {
        role: 'assistant',
        id: 'first-done',
        parts: [{type: 'text', text: 'The first objective is complete.'}],
      },
    ];
    let triaged = false;
    f.deps.sessionApi.generate = async () => {
      triaged = true;
      return {text: '{"kind":"claiming-complete"}'};
    };
    f.deps.sessionApi.promptAsync = async (_, input) => {
      sent.push((input.parts[0] as {text: string}).text);
      return {};
    };
    f.session.setPendingIntent(f.first.state.goalId, {
      goalId: f.first.state.goalId,
      revision: f.first.currentRevision,
      runId: f.first.state.runId,
      messageID: 'first-done',
      toolCallID: 'complete',
      targetStatus: 'complete',
      evidence: 'The first objective is complete.',
      createdAt: Date.now(),
    });
    const checks: unknown[] = [];
    const gate = f.deps.completionGate!;
    const verify = gate.runVerifier;
    gate.runVerifier = async input => {
      checks.push(input.sessionEvidence?.updateGoal);
      return verify(input);
    };
    const hooks = createHooks(f.deps);
    await hooks.event!({type: 'session.idle', sessionID}, f.deps.idleGuard);
    await primary;
    expect(checks).toEqual([
      {goalId: f.first.state.goalId, status: 'complete'},
    ]);
    expect(f.session.listMachines!()).toEqual([f.second, f.third]);
    expect(f.second.state.status).toBe('active');
    if (overtaken) {
      expect(sent).toHaveLength(0);
      await hooks.event!({type: 'session.idle', sessionID}, () => true);
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Second objective');
    expect(f.second.state.turnCount).toBe(1);
    expect(f.third.state.stopReason).toBe('queued');
    expect(triaged).toBe(false);
  });
}

test('primary work starting before the verifier answers cancels completion', async () => {
  const f = await orderedSession();
  const {begin} = watchActivity(f);
  const gate = f.deps.completionGate!;
  const verify = gate.runVerifier;
  gate.runVerifier = async input => {
    await begin();
    return verify(input);
  };
  await applyCompletion(f);
  expect(f.deps.idleGuard?.()).toBe(false);
  expect(f.first.state.status).toBe('active');
  expect(f.second.state.stopReason).toBe('queued');
  expect(f.session.listArchivedResults()).toHaveLength(0);
});

test('recovery pause reports the final unchanged result without spending another turn', async () => {
  const f = await orderedSession();
  await f.first.mutate(
    g => {
      g.lastCandidate = 'head';
      g.lastFingerprint = 'diff';
      g.recoveryTurns = 4;
      g.unchangedResults = 3;
    },
    {source: 'idle-handler', detail: 'Prior attempts on the same files'},
  );
  f.deps.completionGate!.runVerifier = async ({goal}) => ({
    verdict: {
      schema_version: 1,
      task_id: goal.goalId,
      state: 'WORKING',
      candidate: 'head',
      fingerprint: 'diff',
      outstanding: ['The test still fails.'],
      evidence: ['Failed assertion'],
    },
  });
  await applyCompletion(f);
  expect(f.first.state.status).toBe('paused');
  expect(f.second.state.stopReason).toBe('queued');
  const report = await handleCommandOutcome('status --full', f.session);
  expect(report.text).toContain('Recovery turns: 4/12');
  expect(report.text).toContain('Unchanged results: 4/3');
  expect(f.first.state.lastStatus).toContain('4 consecutive unchanged');
});

for (const when of [
  'saving the terminal state',
  'admitting the prompt',
  'human steering',
  'stop',
] as const) {
  test(`budget exhaustion settles across ${when} without a stale prompt`, async () => {
    const f = await orderedSession();
    const {begin, duringCommit} = watchActivity(f);
    const sessionID = f.session.sessionID;
    const hooks = createHooks(f.deps);
    let prompts = 0;
    let stop: Promise<unknown> | undefined;
    if (when === 'saving the terminal state') {
      // The new provider waits on the same machine lock to re-arm any
      // background pause. Allow the commit to release it before joining.
      duringCommit(async () => {
        stop = begin();
      });
    }
    if (when === 'human steering' || when === 'stop') {
      duringCommit(async () => {
        stop = hooks['chat.message']!(
          {sessionID, messageID: 'steer'},
          {
            parts: [
              {
                type: 'text',
                text: when === 'stop' ? 'stop' : 'Save an extra copy too',
              },
            ],
          },
        );
      });
    }
    f.deps.sessionApi.promptAsync = async () => {
      prompts++;
      await begin();
      return {};
    };
    await executeDecision(
      {type: 'budget-limit'},
      sessionID,
      f.session,
      f.first,
      f.deps,
    );
    await stop;
    expect(f.first.state.status).toBe('budgetLimited');
    expect(prompts).toBe(when === 'admitting the prompt' ? 1 : 0);
    if (when === 'stop') {
      expect(f.second.state.stopReason).toBe('explicit pause');
      expect(f.third.state.stopReason).toBe('explicit pause');
    } else {
      expect(f.second.state.status).toBe('active');
      expect(f.third.state.stopReason).toBe('queued');
    }
  });
}
