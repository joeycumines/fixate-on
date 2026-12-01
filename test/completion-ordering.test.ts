import {expect, test} from 'bun:test';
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
    autoPromote: async () => {
      await manager.autoPromote(sessionID);
    },
    beginSettlement: receipt => manager.beginSettlement(receipt),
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
  test(`${path} completion promotes the next queued goal before removing the head`, async () => {
    const f = await orderedSession();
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
  });
}

test('failed completion persistence keeps the head and cannot promote the sequence', async () => {
  const f = await orderedSession();
  f.failPersistence();
  await applyCompletion(f);
  expect(f.first.state.status).toBe('complete');
  expect(f.session.listMachines!()).toContain(f.first);
  expect(f.second.state.status).toBe('paused');
  expect(f.third.state.status).toBe('paused');
  expect(f.session.getMachine()).toBe(f.first);
});
