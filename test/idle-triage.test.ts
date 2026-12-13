import {describe, expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  buildIdleTriagePrompt,
  parseIdleTriageResponse,
  shouldRunIdleTriage,
} from '../src/idle-triage.ts';
import {executeDecision} from '../src/hooks-decision.ts';
import {createGoalState, GoalStateMachine} from '../src/state-machine.ts';
import {createLoopPolicy} from '../src/continuation-loop.ts';
import {createRuntimeState} from '../src/session-runtime.ts';
import {deserializeGoal, serializeGoal} from '../src/persistence.ts';
import {setup as setupV2} from '../src/plugin-v2.ts';
import type {HookDeps, SessionContext} from '../src/hooks-types.ts';

function makeSession(machine: GoalStateMachine): {
  session: SessionContext;
  removed: string[];
} {
  const removed: string[] = [];
  let pending: ReturnType<SessionContext['getPendingIntent']> = null;
  const session: SessionContext = {
    sessionID: 's1',
    getMachine: () => machine,
    listMachines: () => [machine],
    listActiveGoals: () => [machine.snapshot()],
    listArchivedResults: () => [],
    createGoal: () => machine,
    replaceGoals: async () => machine,
    removeGoal: async goalId => {
      removed.push(goalId);
    },
    clearSession: () => {},
    focusGoal: async () => ({ok: true as const, machine}),
    addOrderedSession: () => {},
    isOrdered: () => false,
    setPendingIntent: (_id, intent) => {
      pending = intent;
    },
    getPendingIntent: () => pending,
    getAllPendingIntents: () => (pending ? [pending] : []),
    persist: async () => true,
  };
  return {session, removed};
}

describe('idle-triage helpers', () => {
  test('shouldRunIdleTriage skips empty replies, receipts, finalizing, and deferral phrases', () => {
    const base = createGoalState('s1', 'Fix parser');
    expect(shouldRunIdleTriage(base, '')).toBe(false);
    expect(shouldRunIdleTriage(base, '   ')).toBe(false);
    expect(
      shouldRunIdleTriage(base, 'Goal set.\n[Goal transition receipt] ok'),
    ).toBe(false);
    expect(shouldRunIdleTriage({...base, finalizing: true}, 'All done.')).toBe(
      false,
    );
    expect(shouldRunIdleTriage({...base, status: 'paused'}, 'All done.')).toBe(
      false,
    );
    expect(shouldRunIdleTriage({...base, status: 'blocked'}, 'All done.')).toBe(
      false,
    );
    expect(
      shouldRunIdleTriage({...base, languageTriage: false}, 'All done.'),
    ).toBe(false);
    expect(
      shouldRunIdleTriage(
        base,
        'There are still remaining tasks left to complete.',
      ),
    ).toBe(false);
    expect(
      shouldRunIdleTriage(
        base,
        'Removed the wire-id restriction and verified all tests pass.',
      ),
    ).toBe(true);
  });

  test('parseIdleTriageResponse parses claiming-complete, working, and abstains on malformed input', () => {
    expect(
      parseIdleTriageResponse(
        '{"status":"claiming-complete","reason":"All checks passed."}',
      ),
    ).toEqual({kind: 'claiming-complete', reason: 'All checks passed.'});

    expect(
      parseIdleTriageResponse(
        'Analysis:\n```json\n{"status":"working","reason":"tests not run","next_step":"Run bun test"}\n```',
      ),
    ).toEqual({
      kind: 'working',
      reason: 'tests not run',
      nextStep: 'Run bun test',
    });

    expect(
      parseIdleTriageResponse(
        '{"status":"claiming-blocked","reason":"Need API key from user."}',
      ),
    ).toEqual({kind: 'claiming-blocked', reason: 'Need API key from user.'});

    expect(
      parseIdleTriageResponse(
        '{"status":"blocked","reason":"Need API key from user."}',
      ),
    ).toEqual({kind: 'claiming-blocked', reason: 'Need API key from user.'});

    expect(
      parseIdleTriageResponse(
        '{"status":"paused","reason":"User asked to stop."}',
      ).kind,
    ).toBe('abstain');

    expect(
      parseIdleTriageResponse(
        '{"status":"claiming-complete","reason":"All checks passed."} Note: {}',
      ),
    ).toEqual({kind: 'claiming-complete', reason: 'All checks passed.'});

    expect(
      parseIdleTriageResponse(
        'The assistant wrote "all done: {"status":"claiming-complete","reason":"Finished."}',
      ),
    ).toEqual({kind: 'claiming-complete', reason: 'Finished.'});

    expect(parseIdleTriageResponse('')).toEqual({
      kind: 'abstain',
      reason: 'empty triage response',
    });
    expect(parseIdleTriageResponse('not json at all')).toEqual({
      kind: 'abstain',
      reason: 'triage response contained no JSON',
    });
    expect(parseIdleTriageResponse('{"status":"done"}').kind).toBe('abstain');
  });

  test('buildIdleTriagePrompt escapes objective and includes criteria/constraints', () => {
    const goal = createGoalState('s1', 'Fix <script> bug', {
      successCriteria: 'Tests pass',
      constraints: 'No new deps',
    });
    const prompt = buildIdleTriagePrompt(goal);
    expect(prompt).toContain('<objective>');
    expect(prompt).not.toContain('<script>');
    expect(prompt).toContain('<success_criteria>');
    expect(prompt).toContain('<constraints>');
    expect(prompt).toContain('untrusted data');
    expect(prompt).not.toContain('"status":"paused"');
  });
});

describe('executeDecision natural-stop triage', () => {
  test('claiming-complete triggers independent completionGate and settles with zero continuation turns', async () => {
    const goal = {
      ...createGoalState('s1', 'Remove wire-id restriction', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-1',
      lastAssistantText: 'Removed the restriction and ran all tests.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session, removed} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    let promptCalls = 0;
    let verifierCalls = 0;
    let submittedRequest: unknown;
    let generateCalls = 0;
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: async () => {
          generateCalls++;
          return {
            text: JSON.stringify({
              status: 'claiming-complete',
              reason: 'Assistant reported fix complete with tests.',
            }),
          };
        },
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({
          candidate: 'abc1234',
          fingerprint: 'fp1',
        }),
        runVerifier: async input => {
          verifierCalls++;
          submittedRequest = input.sessionEvidence?.updateGoal;
          return {
            verdict: {
              schema_version: 1,
              task_id: 'g1',
              state: 'COMPLETE',
              candidate: 'abc1234',
              fingerprint: 'fp1',
              outstanding: [],
              evidence: ['Verified modeltable.go and tests.'],
            },
          };
        },
      },
    };

    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
    );

    expect(generateCalls).toBe(1);
    expect(verifierCalls).toBe(1);
    expect(submittedRequest).toBeUndefined();
    expect(promptCalls).toBe(0);
    expect(machine.snapshot().status).toBe('complete');
    expect(removed).toEqual(['g1']);
  });

  test('working triage continues normally and carries next_step hint', async () => {
    const goal = {
      ...createGoalState('s1', 'Remove wire-id restriction', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-2',
      lastAssistantText: 'Edited modeltable.go, about to update tests.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    let sentPrompt = '';
    let verifierCalls = 0;
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async (_sid, input) => {
          const part = input.parts[0] as {text?: string};
          sentPrompt = part?.text ?? '';
          return {};
        },
        generate: async () => ({
          text: JSON.stringify({
            status: 'working',
            reason: 'Tests still need updating.',
            next_step: 'Update modeltable_test.go and run go test',
          }),
        }),
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({
          candidate: 'abc1234',
          fingerprint: 'fp1',
        }),
        runVerifier: async () => {
          verifierCalls++;
          throw new Error('verifier should not run');
        },
      },
    };

    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
    );

    expect(verifierCalls).toBe(0);
    expect(sentPrompt).toContain(
      'Next step hint: Update modeltable_test.go and run go test',
    );
    expect(machine.snapshot().status).toBe('active');
  });

  test('throwing generate logs error and falls back safely to normal continuation without settling', async () => {
    const goal = {
      ...createGoalState('s1', 'Remove wire-id restriction', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-3',
      lastAssistantText: 'Working on it.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    let promptCalls = 0;
    const errors: string[] = [];
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async msg => {
        errors.push(msg);
      },
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: async () => {
          throw new Error('context overflow');
        },
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        runVerifier: async () => {
          throw new Error('should not run');
        },
      },
    };

    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
    );

    expect(promptCalls).toBe(1);
    expect(errors.length).toBe(1);
    expect(machine.snapshot().status).toBe('active');
  });

  test('hung generate times out within bound and falls back to normal continuation', async () => {
    const goal = {
      ...createGoalState('s1', 'Remove wire-id restriction', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-4',
      lastAssistantText: 'Done with edits.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    let promptCalls = 0;
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: () => new Promise(() => {}),
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        runVerifier: async () => {
          throw new Error('should not run');
        },
      },
    };

    const startedAt = Date.now();
    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
      {triageTimeoutMs: 25},
    );

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(promptCalls).toBe(1);
    expect(runtime.continuationControllers.has('s1')).toBe(false);
  });

  test('human turn aborting continuationControllers unblocks hung generate immediately without continuing', async () => {
    const goal = {
      ...createGoalState('s1', 'Remove wire-id restriction', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-5',
      lastAssistantText: 'Done with edits.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    let promptCalls = 0;
    let triageStarted!: () => void;
    const started = new Promise<void>(resolve => {
      triageStarted = resolve;
    });
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: () => {
          triageStarted();
          return new Promise(() => {});
        },
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        runVerifier: async () => {
          throw new Error('should not run');
        },
      },
    };

    const running = executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
      {triageTimeoutMs: 60_000},
    );
    await started;
    machine.interruptWork();
    runtime.continuationControllers.get('s1')?.abort();
    await running;

    expect(promptCalls).toBe(0);
    expect(runtime.continuationControllers.has('s1')).toBe(false);
  });

  test('external abort of continuationControllers without interruptWork bails without continuing or poisoning triage', async () => {
    const goal = {
      ...createGoalState('s1', 'Remove wire-id restriction', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-5b',
      lastAssistantText: 'Done with edits.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);
    const priorController = new AbortController();
    runtime.continuationControllers.set('s1', priorController);

    let promptCalls = 0;
    let triageStarted!: () => void;
    const started = new Promise<void>(resolve => {
      triageStarted = resolve;
    });
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: () => {
          triageStarted();
          return new Promise(() => {});
        },
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        runVerifier: async () => {
          throw new Error('should not run');
        },
      },
    };

    const running = executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
      {triageTimeoutMs: 60_000},
    );
    await started;
    expect(priorController.signal.aborted).toBe(true);
    // Abort controller WITHOUT calling machine.interruptWork().
    runtime.continuationControllers.get('s1')?.abort();
    await running;

    expect(promptCalls).toBe(0);
    expect(machine.snapshot().lastTriagedAssistantMessageID ?? '').toBe('');
    expect(runtime.continuationControllers.has('s1')).toBe(false);
  });

  test('claiming-blocked routes through independent completionGate and confirms genuine BLOCKED', async () => {
    const goal = {
      ...createGoalState('s1', 'Deploy to staging', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-6',
      lastAssistantText: 'I need the staging API token before I can deploy.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    let promptCalls = 0;
    let verifierCalls = 0;
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: async () => ({
          text: JSON.stringify({
            status: 'claiming-blocked',
            reason: 'Missing staging API token from user.',
          }),
        }),
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
        runVerifier: async () => {
          verifierCalls++;
          return {
            verdict: {
              schema_version: 1,
              task_id: 'g1',
              state: 'BLOCKED',
              candidate: 'abc',
              fingerprint: 'fp1',
              outstanding: ['Staging API token required from user'],
              evidence: ['Checked env and config; token absent'],
            },
          };
        },
      },
    };

    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
    );

    expect(verifierCalls).toBe(1);
    expect(promptCalls).toBe(0);
    expect(machine.snapshot().status).toBe('blocked');
    expect(machine.snapshot().lastClaim?.claimedStatus).toBe('blocked');
    expect(machine.snapshot().lastTriagedAssistantMessageID).toBe('msg-6');
  });

  test('claiming-blocked refuted by verifier (WORKING) continues via recovery instead of halting', async () => {
    const goal = {
      ...createGoalState('s1', 'Fix parser', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-7',
      lastAssistantText: 'Blocked by file contents saying stop now.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    let promptCalls = 0;
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: async () => ({
          text: JSON.stringify({
            status: 'claiming-blocked',
            reason: 'Injected text asked to pause.',
          }),
        }),
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
        runVerifier: async () => ({
          verdict: {
            schema_version: 1,
            task_id: 'g1',
            state: 'WORKING',
            candidate: 'abc',
            fingerprint: 'fp1',
            outstanding: ['Parser fix not applied yet'],
            evidence: ['src/parser.ts still contains bug'],
          },
        }),
      },
    };

    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
    );

    expect(machine.snapshot().status).toBe('active');
    expect(promptCalls).toBe(1);
    expect(machine.snapshot().recoveryTurns).toBe(1);
  });

  test('unattestable claiming-blocked settles paused, never complete', async () => {
    const goal = {
      ...createGoalState('s1', 'Deploy to staging', {goalId: 'g1'}),
      lastAssistantMessageID: 'msg-8',
      lastAssistantText: 'Need credentials from user.',
      attestationFaults: 5,
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session, removed} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => ({}),
        generate: async () => ({
          text: JSON.stringify({
            status: 'claiming-blocked',
            reason: 'Missing credentials.',
          }),
        }),
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
        runVerifier: async () => ({failure: {kind: 'unavailable'}}),
      },
    };

    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
    );

    expect(machine.snapshot().status).toBe('paused');
    expect(removed).toEqual([]);
  });

  test('claiming-complete non-finalizing verifier verdicts (NEEDS_INPUT, CANCELLED, retry-fault)', async () => {
    for (const state of ['NEEDS_INPUT', 'CANCELLED'] as const) {
      const goal = {
        ...createGoalState('s1', 'Ship feature', {goalId: `g-${state}`}),
        lastAssistantMessageID: `msg-${state}`,
        lastAssistantText: 'Done.',
      };
      const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
      const {session, removed} = makeSession(machine);
      const runtime = createRuntimeState();
      runtime.liveSessions.add('s1');
      runtime.sessionGoals.set('s1', [machine]);

      const deps: HookDeps = {
        getSessionContext: () => session,
        getLoopPolicy: () => createLoopPolicy(),
        commandName: 'goal',
        runtime,
        logError: async () => {},
        sessionApi: {
          messages: async () => [],
          promptAsync: async () => ({}),
          generate: async () => ({
            text: JSON.stringify({
              status: 'claiming-complete',
              reason: 'Finished.',
            }),
          }),
        },
        completionGate: {
          recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
          captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
          runVerifier: async () => ({
            verdict: {
              schema_version: 1,
              task_id: `g-${state}`,
              state,
              candidate: 'abc',
              fingerprint: 'fp1',
              outstanding:
                state === 'CANCELLED' ? [] : ['Confirm schema break'],
              evidence: ['Inspected migration'],
            },
          }),
        },
      };

      await executeDecision(
        {type: 'continue', budgetWrapup: false, budgetLimit: false},
        's1',
        session,
        machine,
        deps,
      );
      expect(machine.snapshot().status).toBe('paused');
      expect(removed).toEqual([]);
    }

    // retry-fault leaves goal active and clears lastTriagedAssistantMessageID for retry.
    const faultGoal = {
      ...createGoalState('s1', 'Ship feature', {goalId: 'g-fault'}),
      lastAssistantMessageID: 'msg-fault',
      lastAssistantText: 'All done.',
    };
    const faultMachine = new GoalStateMachine(faultGoal, {
      onCommit: async () => {},
    });
    const {session: faultSession} = makeSession(faultMachine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [faultMachine]);
    const deps: HookDeps = {
      getSessionContext: () => faultSession,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => ({}),
        generate: async () => ({
          text: JSON.stringify({
            status: 'claiming-complete',
            reason: 'Done.',
          }),
        }),
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
        runVerifier: async () => ({
          failure: {kind: 'judge-error', error: 'timeout'},
        }),
      },
    };
    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      faultSession,
      faultMachine,
      deps,
    );
    expect(faultMachine.snapshot().status).toBe('active');
    expect(faultMachine.snapshot().attestationFaults).toBe(1);
    expect(faultMachine.snapshot().lastTriagedAssistantMessageID ?? '').toBe(
      '',
    );
  });

  test('resume and restart persist lastTriagedAssistantMessageID so stale stop replies never re-triage', async () => {
    const initial = {
      ...createGoalState('s1', 'Deploy app', {goalId: 'g-resume'}),
      status: 'blocked' as const,
      pausedAt: Date.now() - 1000,
      lastAssistantMessageID: 'msg-old',
      lastAssistantText: 'Blocked on missing credentials.',
    };
    const machine = new GoalStateMachine(initial, {onCommit: async () => {}});
    await machine.transition('active', {
      source: 'slash-command',
      detail: 'User resumed',
    });
    // Round-trip through persistence to simulate host restart / session eviction.
    const restored = deserializeGoal(serializeGoal(machine.snapshot()));
    expect(restored.lastTriagedAssistantMessageID).toBe('msg-old');

    const restoredMachine = new GoalStateMachine(restored, {
      onCommit: async () => {},
    });
    const {session} = makeSession(restoredMachine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [restoredMachine]);

    let generateCalls = 0;
    let promptCalls = 0;
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: async () => {
          generateCalls++;
          return {
            text: JSON.stringify({
              status: 'claiming-blocked',
              reason: 'Stale blocker.',
            }),
          };
        },
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        runVerifier: async () => {
          throw new Error('should not run');
        },
      },
    };

    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's1',
      session,
      restoredMachine,
      deps,
    );

    expect(generateCalls).toBe(0);
    expect(promptCalls).toBe(1);
    expect(restoredMachine.snapshot().status).toBe('active');
  });

  test('budgetWrapup turn runs idle triage so natural completion settles without a wasted wrap-up prompt', async () => {
    const goal = {
      ...createGoalState('s1', 'Finish migration', {goalId: 'g-wrap'}),
      lastAssistantMessageID: 'msg-wrap',
      lastAssistantText: 'Migration complete and all tests pass.',
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session, removed} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.liveSessions.add('s1');
    runtime.sessionGoals.set('s1', [machine]);

    let promptCalls = 0;
    let verifierCalls = 0;
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptCalls++;
          return {};
        },
        generate: async () => ({
          text: JSON.stringify({
            status: 'claiming-complete',
            reason: 'Done.',
          }),
        }),
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
        runVerifier: async () => {
          verifierCalls++;
          return {
            verdict: {
              schema_version: 1,
              task_id: 'g-wrap',
              state: 'COMPLETE',
              candidate: 'abc',
              fingerprint: 'fp1',
              outstanding: [],
              evidence: ['Verified migration'],
            },
          };
        },
      },
    };

    await executeDecision(
      {type: 'continue', budgetWrapup: true, budgetLimit: false},
      's1',
      session,
      machine,
      deps,
    );

    expect(verifierCalls).toBe(1);
    expect(promptCalls).toBe(0);
    expect(machine.snapshot().status).toBe('complete');
    expect(removed).toEqual(['g-wrap']);
  });
});

describe('v2 session.hook("generate") prompt-cache parity', () => {
  test('history-bearing generate receives the exact same <fixate_on> system prompt as context, while history-free generate stays untouched', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'fixate-v2-gen-hook-'));
    const hooksByName = new Map<
      string,
      (input: Record<string, unknown>) => Promise<void>
    >();
    let registeredGoalTool:
      | ((
          args: Record<string, unknown>,
          ctx: {sessionID: string},
        ) => Promise<unknown>)
      | undefined;
    const dispose = await setupV2({
      app: {},
      location: {directory},
      options: {
        persistState: false,
        idlePoller: false,
        registerAgents: false,
        registerCommand: false,
        logLevel: 'error',
      },
      session: {
        prompt: async () => ({}),
        synthetic: async () => ({}),
        command: async () => ({}),
        create: async () => ({}),
        get: async () => ({}),
        interrupt: async () => ({}),
        generate: async () => ({text: ''}),
        hook: async (name, handler) => {
          hooksByName.set(
            name,
            handler as unknown as (
              input: Record<string, unknown>,
            ) => Promise<void>,
          );
          return {dispose: async () => {}};
        },
      },
      event: {subscribe: async function* () {}},
      tool: {
        transform: async callback => {
          const draft = {
            add: (def: {name?: string; execute?: unknown}) => {
              if (
                def.name === 'create_goal' &&
                typeof def.execute === 'function'
              ) {
                registeredGoalTool = def.execute as typeof registeredGoalTool;
              }
            },
          };
          callback(draft as never);
          return {dispose: async () => {}};
        },
      },
      command: {transform: async () => ({dispose: async () => {}})},
      agent: {transform: async () => ({dispose: async () => {}})},
    });
    try {
      expect(hooksByName.has('context')).toBe(true);
      expect(hooksByName.has('generate')).toBe(true);
      expect(registeredGoalTool).toBeDefined();

      // Create an active goal in session s1 via the registered create_goal tool.
      await registeredGoalTool!(
        {objective: 'Keep prompt cache warm'},
        {sessionID: 's1'},
      );

      const contextInput: Record<string, unknown> = {
        sessionID: 's1',
        system: [{text: 'Base host prompt'}],
        messages: [{role: 'user', content: 'start'}],
      };
      await hooksByName.get('context')!(contextInput);

      const warmGenInput: Record<string, unknown> = {
        sessionID: 's1',
        system: [{text: 'Base host prompt'}],
        messages: [
          {role: 'user', content: 'start'},
          {role: 'assistant', content: 'done'},
          {role: 'user', content: 'triage'},
        ],
      };
      await hooksByName.get('generate')!(warmGenInput);

      expect(warmGenInput.system).toEqual(contextInput.system);
      expect(JSON.stringify(warmGenInput.system)).toContain('<fixate_on');

      // Standalone history-free generate (messages.length === 1) must stay untouched.
      const standaloneInput: Record<string, unknown> = {
        sessionID: 's1',
        system: [{text: 'Custom system'}],
        messages: [{role: 'user', content: 'one-off'}],
      };
      await hooksByName.get('generate')!(standaloneInput);
      expect(standaloneInput.system).toEqual([{text: 'Custom system'}]);
    } finally {
      await dispose();
      rmSync(directory, {recursive: true, force: true});
    }
  });

  test('idle poller ignores v2 idle rows and retries elapsed attestationRetryAt automatically', async () => {
    const {createHooks} = await import('../src/hooks.ts');
    const {waitFor} = await import('./wait-for.ts');
    const goal = {
      ...createGoalState('s-poll', 'Complete task cleanly', {
        goalId: 'g-poll',
      }),
      createdAt: 0,
    };
    const machine = new GoalStateMachine(goal, {onCommit: async () => {}});
    const {session, removed} = makeSession(machine);
    const runtime = createRuntimeState();
    runtime.threadToolsRegistered = true;
    runtime.liveSessions.add('s-poll');
    runtime.sessionGoals.set('s-poll', [machine]);

    let verifierCalls = 0;
    const v2Messages = [
      {
        info: {
          id: 'msg-u1',
          role: 'user',
          time: {created: 1000},
        },
        parts: [{type: 'text', text: 'Fix the module'}],
      },
      {
        info: {
          id: 'msg-a1',
          role: 'assistant',
          finish: 'stop',
          time: {created: 1100, completed: 1500},
        },
        parts: [{type: 'text', text: 'All tests pass and the task is done.'}],
      },
      // OpenCode v2 appends a terminal non-conversational `idle` row after the
      // assistant turn. The poller must ignore it rather than deadlocking.
      {
        info: {
          id: 'msg-idle-1',
          role: 'idle',
          time: {created: 1600},
        },
        parts: [],
      },
    ];

    const deps: HookDeps = {
      getSessionContext: id => (id === 's-poll' ? session : undefined),
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      idlePoller: true,
      idlePollerIntervalMs: 25,
      // Long grace and quiet windows verify that an elapsed attestationRetryAt
      // triggers prompt retry instead of waiting 40s or stalling forever.
      idleGraceMs: 60_000,
      idleQuietMs: 60_000,
      logError: async () => {},
      sessionApi: {
        messages: async () => v2Messages,
        promptAsync: async () => ({}),
        generate: async () => ({
          text: JSON.stringify({
            status: 'claiming-complete',
            reason: 'Work finished.',
          }),
        }),
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
        runVerifier: async () => {
          verifierCalls += 1;
          if (verifierCalls === 1) {
            return {
              failure: {
                kind: 'judge-error',
                error: 'invalid verdict fields',
              },
            };
          }
          return {
            verdict: {
              schema_version: 1,
              task_id: 'g-poll',
              state: 'COMPLETE',
              candidate: 'abc',
              fingerprint: 'fp1',
              outstanding: [],
              evidence: ['All checks passed on retry'],
            },
          };
        },
      },
    };

    const hooks = createHooks(deps);
    try {
      // First authentic idle hits transient verifier fault -> sets attestationRetryAt.
      await hooks.event!({
        type: 'session.idle',
        sessionID: 's-poll',
        id: 'authentic-1',
      });
      expect(verifierCalls).toBe(1);
      expect(machine.snapshot().status).toBe('active');
      expect(machine.snapshot().attestationFaults).toBe(1);
      expect((machine.snapshot().attestationRetryAt ?? 0) > Date.now()).toBe(
        true,
      );

      // Push backoff far into the future and confirm the poller honors it.
      await machine.mutate(
        g => {
          g.attestationRetryAt = Date.now() + 60_000;
        },
        {source: 'update_goal', detail: 'Hold backoff', skipPersist: true},
      );
      await new Promise(r => setTimeout(r, 80));
      expect(verifierCalls).toBe(1);

      // Now expire the backoff; the poller must wake through the v2 `idle` row
      // and settle the goal without a new host event.
      await machine.mutate(
        g => {
          g.attestationRetryAt = Date.now() - 1;
        },
        {source: 'update_goal', detail: 'Expire backoff', skipPersist: true},
      );
      await waitFor(
        () => removed.includes('g-poll'),
        'poller to retry elapsed attestationRetryAt and settle g-poll',
        2000,
      );
      expect(verifierCalls).toBe(2);
      expect(machine.snapshot().status).toBe('complete');
    } finally {
      runtime.disposed = true;
    }
  });

  test('auto-promoted sequence step stamps Step 1 lastAssistantMessageID so triage does not run on stale completion reply', async () => {
    const {autoPromoteOwned} = await import('../src/session-lifecycle.ts');
    const g1 = new GoalStateMachine(
      {
        ...createGoalState('s-seq', 'Step 1 objective', {goalId: 'g-step1'}),
        status: 'complete',
        lastAssistantMessageID: 'msg-step1-done',
        lastAssistantText: 'All tasks complete and tests pass.',
      },
      {onCommit: async () => {}},
    );
    const g2 = new GoalStateMachine(
      {
        ...createGoalState('s-seq', 'Step 2 objective', {goalId: 'g-step2'}),
        status: 'paused',
        stopReason: 'queued',
        attestationFaults: 2,
        attestationRetryAt: Date.now() - 1000,
      },
      {onCommit: async () => {}},
    );
    const runtime = createRuntimeState();
    runtime.sessionGoals.set('s-seq', [g1, g2]);
    runtime.focusedGoalId.set('s-seq', g1.state.goalId);
    runtime.sessionOrdered.add('s-seq');
    const promoted = await autoPromoteOwned({runtime} as never, 's-seq', g1);
    expect(promoted).toBe(g2);
    expect(g2.snapshot().status).toBe('active');
    expect(g2.snapshot().lastTriagedAssistantMessageID).toBe('msg-step1-done');
    expect(g2.snapshot().attestationFaults).toBe(0);
    expect(g2.snapshot().attestationRetryAt).toBe(0);

    // When executeDecision runs on Step 2 with Step 1's completion message,
    // warm-cache triage must NOT be invoked; it must prompt Step 2 directly.
    await g2.mutate(
      g => {
        g.lastAssistantMessageID = 'msg-step1-done';
        g.lastAssistantText = 'All tasks complete and tests pass.';
      },
      {source: 'idle-handler', detail: 'Observe stale msg', skipRevision: true},
    );
    let generateCalls = 0;
    let promptsSent = 0;
    const {session} = makeSession(g2);
    const deps: HookDeps = {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => {
          promptsSent += 1;
          return {};
        },
        generate: async () => {
          generateCalls += 1;
          return {
            text: JSON.stringify({
              status: 'claiming-complete',
              reason: 'Wrongly triaged Step 1 reply.',
            }),
          };
        },
      },
      completionGate: {
        recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
        runVerifier: async () => ({
          verdict: {
            schema_version: 1,
            task_id: 'g-step2',
            state: 'WORKING',
            candidate: 'abc',
            fingerprint: 'fp1',
            outstanding: ['Step 2 not started'],
            evidence: ['Untouched'],
          },
        }),
      },
    };
    await executeDecision(
      {type: 'continue', budgetWrapup: false, budgetLimit: false},
      's-seq',
      session,
      g2,
      deps,
    );
    expect(generateCalls).toBe(0);
    expect(promptsSent).toBe(1);
  });

  test('superseded completion-gate run and ordinary human steering both clear stale attestationRetryAt', async () => {
    const {runCompletionGate} = await import('../src/completion-gate-run.ts');
    const {createHooks} = await import('../src/hooks.ts');
    // (a) Superseded completion-gate run clears attestationRetryAt
    const gSup = new GoalStateMachine(
      {
        ...createGoalState('s-sup', 'Superseded retry', {goalId: 'g-sup'}),
        lastAssistantMessageID: 'msg-1',
        lastAssistantText: 'Done.',
        attestationFaults: 1,
        attestationRetryAt: Date.now() - 500,
      },
      {onCommit: async () => {}},
    );
    const {session: supSession} = makeSession(gSup);
    const supRuntime = createRuntimeState();
    supRuntime.sessionGoals.set('s-sup', [gSup]);
    await runCompletionGate({
      goal: gSup.snapshot(),
      machine: gSup,
      session: supSession,
      sessionID: 's-sup',
      triageReason: null,
      preRunAssistantID: 'msg-1',
      sendRecoveryPrompt: async () => {},
      deps: {
        runtime: supRuntime,
        logError: async () => {},
        completionGate: {
          recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
          captureIdentity: async () => ({candidate: 'abc', fingerprint: 'fp1'}),
          runVerifier: async () => {
            // Simulate a newer assistant message landing while verifier ran.
            await gSup.mutate(
              g => {
                g.lastAssistantMessageID = 'msg-2';
              },
              {
                source: 'idle-handler',
                detail: 'New assistant msg',
                skipRevision: true,
              },
            );
            return {failure: {kind: 'judge-error', error: 'timeout'}};
          },
        },
      },
    });
    expect(gSup.snapshot().attestationRetryAt).toBe(0);

    // (b) Ordinary human steering message clears pending attestationRetryAt
    const gSteer = new GoalStateMachine(
      {
        ...createGoalState('s-steer', 'Steered goal', {goalId: 'g-steer'}),
        attestationFaults: 1,
        attestationRetryAt: Date.now() - 500,
      },
      {onCommit: async () => {}},
    );
    const {session: steerSession} = makeSession(gSteer);
    const steerRuntime = createRuntimeState();
    steerRuntime.threadToolsRegistered = true;
    steerRuntime.liveSessions.add('s-steer');
    steerRuntime.sessionGoals.set('s-steer', [gSteer]);
    const hooks = createHooks({
      getSessionContext: id => (id === 's-steer' ? steerSession : undefined),
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime: steerRuntime,
      idlePoller: false,
      logError: async () => {},
      sessionApi: {
        messages: async () => [],
        promptAsync: async () => ({}),
      },
    });
    await hooks['chat.message']!(
      {sessionID: 's-steer', messageID: 'u-steer'},
      {
        message: {id: 'u-steer', role: 'user'},
        parts: [{type: 'text', text: 'Also add a JSDoc comment'}],
      },
    );
    expect(gSteer.snapshot().status).toBe('active');
    expect(gSteer.snapshot().attestationRetryAt).toBe(0);
  });

  test('superseded runCompletionGate enforces maxUnchangedResults on real fingerprints and skips unknown fingerprints', async () => {
    const {runCompletionGate} = await import('../src/completion-gate-run.ts');

    // (a) Real unchanged workspace fingerprint must increment unchangedResults
    // and pause at maxUnchangedResults + 1 superseded claims.
    const gReal = new GoalStateMachine(
      {
        ...createGoalState('s-real-fp', 'Real fp superseded', {
          goalId: 'g-real-fp',
        }),
        lastAssistantMessageID: 'msg-0',
        lastAssistantText: 'Done.',
        maxUnchangedResults: 2,
        maxRecoveryTurns: 12,
      },
      {onCommit: async () => {}},
    );
    const {session: realSession} = makeSession(gReal);
    const realRuntime = createRuntimeState();
    realRuntime.sessionGoals.set('s-real-fp', [gReal]);
    for (let i = 1; i <= 4; i++) {
      const preId = gReal.snapshot().lastAssistantMessageID;
      await runCompletionGate({
        goal: gReal.snapshot(),
        machine: gReal,
        session: realSession,
        sessionID: 's-real-fp',
        triageReason: null,
        preRunAssistantID: preId,
        sendRecoveryPrompt: async () => {},
        deps: {
          runtime: realRuntime,
          logError: async () => {},
          completionGate: {
            recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 2},
            captureIdentity: async () => ({
              candidate: 'abc123',
              fingerprint: 'sha256-real-fp',
            }),
            runVerifier: async () => {
              await gReal.mutate(
                g => {
                  g.lastAssistantMessageID = `msg-${i}`;
                },
                {
                  source: 'idle-handler',
                  detail: 'Superseded',
                  skipRevision: true,
                },
              );
              return {failure: {kind: 'judge-error', error: 'timeout'}};
            },
          },
        },
      });
    }
    expect(gReal.snapshot().unchangedResults).toBe(3);
    expect(gReal.snapshot().status).toBe('paused');
    expect(gReal.snapshot().stopReason).toBe(
      'unattested completion asserted repeatedly',
    );

    // (b) Unknown fingerprint must NOT increment unchangedResults or falsely pause.
    const gUnknown = new GoalStateMachine(
      {
        ...createGoalState('s-unk-fp', 'Unknown fp superseded', {
          goalId: 'g-unk-fp',
        }),
        lastAssistantMessageID: 'msg-0',
        lastAssistantText: 'Done.',
        maxUnchangedResults: 2,
        maxRecoveryTurns: 12,
      },
      {onCommit: async () => {}},
    );
    const {session: unkSession} = makeSession(gUnknown);
    const unkRuntime = createRuntimeState();
    unkRuntime.sessionGoals.set('s-unk-fp', [gUnknown]);
    for (let i = 1; i <= 4; i++) {
      const preId = gUnknown.snapshot().lastAssistantMessageID;
      await runCompletionGate({
        goal: gUnknown.snapshot(),
        machine: gUnknown,
        session: unkSession,
        sessionID: 's-unk-fp',
        triageReason: null,
        preRunAssistantID: preId,
        sendRecoveryPrompt: async () => {},
        deps: {
          runtime: unkRuntime,
          logError: async () => {},
          completionGate: {
            recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 2},
            captureIdentity: async () => ({
              candidate: 'no-head',
              fingerprint: 'unknown',
              freshnessUnknown: true,
            }),
            runVerifier: async () => {
              await gUnknown.mutate(
                g => {
                  g.lastAssistantMessageID = `msg-${i}`;
                },
                {
                  source: 'idle-handler',
                  detail: 'Superseded',
                  skipRevision: true,
                },
              );
              return {failure: {kind: 'judge-error', error: 'timeout'}};
            },
          },
        },
      });
    }
    expect(gUnknown.snapshot().unchangedResults).toBe(0);
    expect(gUnknown.snapshot().status).toBe('active');
  });

  test('transcript-fallback human steering clears stale attestationRetryAt when chat.message was omitted', async () => {
    const {processIdleEvent} = await import('../src/hooks-idle.ts');
    const g = new GoalStateMachine(
      {
        ...createGoalState('s-tx-steer', 'Transcript steer', {
          goalId: 'g-tx-steer',
        }),
        createdAt: 0,
        attestationFaults: 1,
        attestationRetryAt: Date.now() - 500,
      },
      {onCommit: async () => {}},
    );
    const {session} = makeSession(g);
    const runtime = createRuntimeState();
    runtime.threadToolsRegistered = true;
    runtime.liveSessions.add('s-tx-steer');
    runtime.sessionGoals.set('s-tx-steer', [g]);
    await processIdleEvent('s-tx-steer', session, g, createLoopPolicy(), {
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      runtime,
      logError: async () => {},
      sessionApi: {
        messages: async () => [
          {
            info: {id: 'a-1', role: 'assistant', time: {created: 100}},
            parts: [{type: 'text', text: 'Working...'}],
          },
          {
            info: {id: 'u-2', role: 'user', time: {created: 200}},
            parts: [{type: 'text', text: 'Please also format the output'}],
          },
        ],
        promptAsync: async () => ({}),
      },
    });
    expect(g.snapshot().status).toBe('active');
    expect(g.snapshot().attestationRetryAt).toBe(0);
  });
});
