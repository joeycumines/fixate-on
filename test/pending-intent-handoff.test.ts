import {expect, test} from 'bun:test';
import {executeDecision, sendRecoveryPrompt} from '../src/hooks-decision.ts';
import {handleUpdateGoal} from '../src/tools.ts';
import type {PendingIntent} from '../src/state-machine.ts';
import {determinePressureRung} from '../src/recovery-pressure.ts';
import {createIdleStateFixture} from './idle-state-fixture.ts';

for (const path of [
  'no verifier',
  'judge rejection',
  'blocked',
  'recovery',
] as const) {
  test(`${path}: old work cannot clear an intent created at its awaited return boundary`, async () => {
    // Host/tool promises may resolve between the work scope's return and its
    // caller's continuation. The new request uses the real update_goal handler,
    // after the real chat hook has invalidated the older operation.
    for (let delay = 0; delay <= 5; delay++) {
      const f = createIdleStateFixture({
        pressureRung: determinePressureRung(1, 12),
      });
      const old: PendingIntent = {
        goalId: f.machine.state.goalId,
        runId: f.machine.state.runId,
        revision: f.machine.currentRevision,
        messageID: '',
        toolCallID: 'old-call',
        targetStatus: path === 'blocked' ? 'blocked' : 'complete',
        evidence: '',
        createdAt: Date.now(),
      };
      let pending: PendingIntent | null = old;
      let fresh: PendingIntent | null = null;
      f.session.getPendingIntent = () => pending;
      f.session.setPendingIntent = (_id, value) => {
        pending = value;
      };
      let resolveInput!: () => void;
      let rejectInput!: (error: unknown) => void;
      const inputDone = new Promise<void>((resolve, reject) => {
        resolveInput = resolve;
        rejectInput = reject;
      });
      const scheduleInput = () => {
        let remaining = delay;
        const tick = () => {
          if (remaining-- > 0) {
            queueMicrotask(tick);
            return;
          }
          // The control boundary is synchronous even though the hook returns a
          // Promise. The subsequent tool call is a new request at that boundary.
          void f.hooks['chat.message']!(
            {sessionID: f.session.sessionID, messageID: 'new-input'},
            {parts: [{type: 'text', text: 'Check the revised objective.'}]},
          );
          const request = handleUpdateGoal(f.session, {status: 'complete'});
          fresh = pending;
          void request.then(resolveInput, rejectInput);
        };
        queueMicrotask(tick);
      };
      if (path === 'blocked') {
        const original = f.machine.transition.bind(f.machine);
        f.machine.transition = async (...args) => {
          const result = await original(...args);
          if (args[0] === 'blocked') scheduleInput();
          return result;
        };
      } else {
        const detail =
          path === 'no verifier'
            ? 'Completion check abstained without a verifier'
            : path === 'judge rejection'
              ? "Set last status to the judge's rejection reason"
              : 'Verifier WORKING — recovery 1/12';
        const original = f.machine.mutate.bind(f.machine);
        f.machine.mutate = async (fn, options) => {
          const result = await original(fn, options);
          if (options.detail === detail) scheduleInput();
          return result;
        };
      }
      if (path === 'judge rejection')
        f.deps.completionJudge = async () => ({
          approved: false,
          reason: 'The earlier objective still has missing work.',
        });
      if (path === 'recovery') {
        await sendRecoveryPrompt(
          f.session.sessionID,
          f.session,
          f.machine,
          f.deps,
          {
            schema_version: 1,
            task_id: f.machine.state.goalId,
            state: 'WORKING',
            candidate: 'head',
            fingerprint: 'diff',
            outstanding: ['A test still fails.'],
            evidence: ['Observed failed test'],
          },
          {recoveryTurns: 1, maxRecoveryTurns: 12},
          {
            taskID: f.machine.state.goalId,
            recoveryTurns: 1,
            unchangedResults: 0,
            lastCandidate: 'head',
            lastFingerprint: 'diff',
          },
          null,
        );
      } else {
        await executeDecision(
          {type: 'apply-pending-intent', intent: old},
          f.session.sessionID,
          f.session,
          f.machine,
          f.deps,
        );
      }
      await inputDone;
      expect(fresh).not.toBeNull();
      expect(fresh).not.toBe(old);
      expect(
        f.session.getPendingIntent(old.goalId),
        `microtask boundary ${delay}`,
      ).toBe(fresh);
    }
  });
}
