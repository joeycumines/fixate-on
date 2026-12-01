import {expect, test} from 'bun:test';
import {runCompletionGate} from '../src/completion-gate-run.ts';
import {sendRecoveryPrompt} from '../src/hooks-decision.ts';
import {createIdleStateFixture} from './idle-state-fixture.ts';

function recoveryFixture(identityMismatch?: string) {
  const f = createIdleStateFixture();
  const run = () =>
    runCompletionGate({
      goal: f.machine.snapshot(),
      machine: f.machine,
      session: f.session,
      sessionID: f.session.sessionID,
      deps: {
        ...f.deps,
        completionGate: {
          captureIdentity: async () => ({
            candidate: 'head',
            fingerprint: 'diff',
          }),
          runVerifier: async ({goal}) =>
            identityMismatch
              ? {
                  failure: {
                    kind: 'identity-mismatch',
                    detail: identityMismatch,
                  },
                }
              : {
                  verdict: {
                    schema_version: 1,
                    task_id: goal.goalId,
                    state: 'WORKING',
                    candidate: 'head',
                    fingerprint: 'diff',
                    outstanding: ['The empty-input test still fails.'],
                    evidence: [],
                  },
                },
          recoveryConfig: {maxRecoveryTurns: 12, maxUnchangedResults: 3},
        },
      },
      triageReason: null,
      preRunAssistantID: '',
      // This is the same synchronous forwarding callback as executeDecision.
      sendRecoveryPrompt: args =>
        sendRecoveryPrompt(
          args.sessionID,
          f.session,
          args.machine,
          f.deps,
          args.verdict,
          args.recovery,
          args.nextState,
          args.phraseReason,
          args.claimText,
        ),
    });
  return {...f, run};
}

test('a human turn cannot be adopted while a claim hands off to recovery', async () => {
  // Claim persistence, its work scope, and the gate each await a Promise. Sweep
  // the surrounding microtasks because a host event can resolve between those
  // return boundaries, after a scope checked ownership but before its caller
  // resumes. No timer delay or changed state-machine implementation is needed.
  for (let delay = 0; delay <= 8; delay++) {
    const f = recoveryFixture();
    let humanReceived = false;
    let promptsAfterHuman = 0;
    let resolveSteered!: () => void;
    let rejectSteered!: (error: unknown) => void;
    const steered = new Promise<void>((resolve, reject) => {
      resolveSteered = resolve;
      rejectSteered = reject;
    });
    const originalMutation = f.machine.mutate.bind(f.machine);
    f.machine.mutate = async (fn, options) => {
      const result = await originalMutation(fn, options);
      if (options.detail.startsWith('Recorded claim ')) {
        let remaining = delay;
        const tick = () => {
          if (remaining-- > 0) {
            queueMicrotask(tick);
            return;
          }
          humanReceived = true;
          void f.hooks['chat.message']!(
            {sessionID: f.session.sessionID, messageID: 'new-human-input'},
            {parts: [{type: 'text', text: 'Also check the migration.'}]},
          ).then(resolveSteered, rejectSteered);
        };
        queueMicrotask(tick);
      }
      return result;
    };
    const originalPrompt = f.deps.sessionApi.promptAsync;
    f.deps.sessionApi.promptAsync = async (...args) => {
      if (humanReceived) promptsAfterHuman++;
      return originalPrompt(...args);
    };
    await f.run();
    await steered;
    expect(humanReceived).toBe(true);
    expect(promptsAfterHuman, `microtask boundary ${delay}`).toBe(0);
    expect(f.machine.state.status).toBe('active');
  }
});

test('an uninterrupted working verdict still sends one recovery turn', async () => {
  const f = recoveryFixture();
  await f.run();
  expect(f.machine.state.recoveryTurns).toBe(1);
  expect(f.prompts).toHaveLength(1);
  expect(f.machine.state.lastClaim?.outcome.status).toBe('claim-refuted');
});

test('identity-mismatch recovery retains the evaluated verdict and its evidence', async () => {
  const f = recoveryFixture('The judge described a different revision.');
  await f.run();
  const check = f.machine.state.lastClaim?.check;
  expect(check?.verdict).toBe('WORKING');
  expect(check?.evidence).toEqual([
    'verifier failure: verdict does not attest to this candidate (The judge described a different revision.)',
  ]);
  expect(f.machine.state.lastClaim?.outcome.status).toBe('claim-refuted');
  expect(f.machine.state.recoveryTurns).toBe(1);
  expect(f.machine.state.status).toBe('active');
  expect(f.prompts).toHaveLength(1);
});
