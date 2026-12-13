// The ledger distinguishes a host idle from a fallback poll across restart.
import {describe, expect, test} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GoalsPlugin} from '../src/plugin.ts';
import {readWalEntries, recoverState} from '../src/persistence-wal.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import {POLL_EVENT_PREFIX} from '../src/hooks.ts';

const RECOVERY_SESSION = 'ses_prov_recovery';

/**
 * Create a running goal in `workspace` and dispose, leaving it persisted and
 * ACTIVE so the next `GoalsPlugin` over the same workspace restores it into the
 * recovery pause that the first idle re-arms.
 */
async function seedRunningGoal(
  workspace: string,
  sessionID: string,
): Promise<void> {
  const hooks = await GoalsPlugin({directory: workspace}, {idlePoller: false});
  try {
    await hooks['command.execute.before']!(
      {command: 'goal', sessionID, arguments: 'a goal that was running'},
      {parts: []},
    );
  } finally {
    await hooks.dispose?.();
  }
}

/**
 * Restart over an existing workspace and fire one first idle; return the sources
 * the ledger then holds.
 *
 * A restart is what puts a goal into `recoveryPendingSessions`, and therefore what
 * makes the RECOVERY re-arm the one that runs.
 */
async function rearmSourcesAfterRestart(
  workspace: string,
  sessionID: string,
  idleId: string,
): Promise<string[]> {
  // idlePoller false here: these cases assert on the RE-ARM's provenance,
  // not on the sweep, so no background sweep may fire mid-case. The sweep's
  // own liveness gate is covered in idle-poll-fallback.test.ts, which runs the
  // poller. A hand-delivered poll id stands in for the sweep's sanctioned
  // idle. Marking the session live must not itself consume the recovery flag, so
  // it is done through a status read — a read-only command that marks liveness
  // without moving goal state — rather than a second goal-creating dispatch.
  const hooks = await GoalsPlugin({directory: workspace}, {idlePoller: false});
  try {
    await hooks['command.execute.before']!(
      {command: 'goal', sessionID, arguments: 'status'},
      {parts: []},
    );
    await hooks.event!({type: 'session.idle', sessionID, id: idleId} as never);
    const ledger = sessionStatePaths(
      join(workspace, '.opencode', 'goals'),
      sessionID,
    ).ledgerPath;
    return (await readWalEntries(ledger)).map(e => e.transition.source);
  } finally {
    await hooks.dispose?.();
  }
}

describe('the recovery re-arm records WHICH idle brought the goal back', () => {
  test("a host idle and the poller's synthetic idle write different sources", async () => {
    // Read from the LEDGER, not from an API, because the ledger is the thing under
    // suspicion: the whole defect is that the durable record could not tell them
    // apart, so asserting on an in-memory value would assert nothing.
    const hostRoot = await mkdtemp(join(tmpdir(), 'rearm-host-'));
    const pollRoot = await mkdtemp(join(tmpdir(), 'rearm-poll-'));
    try {
      await seedRunningGoal(hostRoot, RECOVERY_SESSION);
      const fromHost = await rearmSourcesAfterRestart(
        hostRoot,
        RECOVERY_SESSION,
        'an-authentic-host-idle',
      );
      await seedRunningGoal(pollRoot, RECOVERY_SESSION);
      const fromPoller = await rearmSourcesAfterRestart(
        pollRoot,
        RECOVERY_SESSION,
        `${POLL_EVENT_PREFIX}7`,
      );

      expect(
        fromHost,
        'the host-delivered idle recorded a poll-idle re-arm',
      ).not.toContain('poll-idle');
      expect(
        fromPoller,
        "the poller's idle recorded no poll-idle re-arm, so the distinction is not in the ledger",
      ).toContain('poll-idle');
      // The recovery pause itself is recorded too, so the token did not REPLACE
      // the old one — which is the failure a rename would produce.
      expect(fromHost).toContain('idle-handler');
    } finally {
      await rm(hostRoot, {recursive: true, force: true});
      await rm(pollRoot, {recursive: true, force: true});
    }
  }, 60_000);

  test("the distinction is DURABLE, read back through the plugin's own reader", async () => {
    // "Durable" is the whole claim, so it is tested after the writing plugin is
    // gone and through `recoverState` rather than by re-reading the file the test
    // just wrote.
    const root = await mkdtemp(join(tmpdir(), 'rearm-restart-'));
    try {
      await seedRunningGoal(root, RECOVERY_SESSION);
      // Restart, then a POLLER idle re-arms the recovery pause.
      await rearmSourcesAfterRestart(
        root,
        RECOVERY_SESSION,
        `${POLL_EVENT_PREFIX}3`,
      );

      // A fresh reader, from a cold process's point of view.
      const paths = sessionStatePaths(
        join(root, '.opencode', 'goals'),
        RECOVERY_SESSION,
      );
      const entries = await readWalEntries(paths.ledgerPath);
      const rearm = entries.filter(e => e.transition.source === 'poll-idle');
      expect(
        rearm.length,
        'the poller-driven re-arm is not in the ledger after the writing plugin is gone',
      ).toBeGreaterThan(0);

      // And through the plugin's own recovery: the restored goal is ACTIVE — the
      // re-arm took effect and the record says a POLLER did it, which is the pair
      // of facts a reader needs and could not previously have together.
      const recovered = await recoverState(paths.statePath, paths.ledgerPath);
      expect(
        recovered.goals.map(g => g.status),
        'the re-armed goal did not come back running',
      ).toEqual(['active']);
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  }, 60_000);

  test('a second restart keeps recovery eligible without a second pause or a fresh budget', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rearm-again-'));
    const paths = sessionStatePaths(
      join(directory, '.opencode', 'goals'),
      RECOVERY_SESSION,
    );
    try {
      const first = await GoalsPlugin({directory}, {idlePoller: false});
      try {
        await first['command.execute.before']!(
          {
            command: 'goal',
            sessionID: RECOVERY_SESSION,
            arguments: 'restore the running goal',
          },
          {parts: []},
        );
        const runtime = (first as typeof first & {runtime: RuntimeState})
          .runtime;
        const machine = runtime.sessionGoals.get(RECOVERY_SESSION)![0];
        await machine.mutate(
          g => {
            g.recoveryTurns = 3;
            g.lastFingerprint = 'unchanged';
          },
          {source: 'idle-handler', detail: 'recovery in progress'},
        );
      } finally {
        await first.dispose?.();
      }
      const second = await GoalsPlugin({directory}, {idlePoller: false});
      await second.dispose?.();
      const before = await recoverState(paths.statePath, paths.ledgerPath);
      expect(before.goals[0].stopReason).toBe('recovery');
      await rearmSourcesAfterRestart(
        directory,
        RECOVERY_SESSION,
        POLL_EVENT_PREFIX + '5',
      );
      const after = await recoverState(paths.statePath, paths.ledgerPath);
      expect(after.goals[0]).toMatchObject({
        status: 'active',
        recoveryTurns: 3,
        lastFingerprint: 'unchanged',
      });
      const entries = await readWalEntries(paths.ledgerPath);
      expect(
        entries.filter(e => e.transition.source === 'recovery'),
      ).toHaveLength(1);
      expect(
        entries.find(e => e.transition.source === 'poll-idle')?.revision,
      ).toBe(before.goals[0].revision + 1);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  test('CONTROL: an idle that re-arms nothing records no provenance', async () => {
    // The control. A rule that stamped `poll-idle` on every idle would satisfy the
    // cases above while asserting nothing about re-arms, so this pins the negative:
    // an idle for a session with nothing to re-arm writes no ledger entry at all.
    const root = await mkdtemp(join(tmpdir(), 'rearm-control-'));
    try {
      const hooks = await GoalsPlugin({directory: root}, {idlePoller: false});
      try {
        await hooks.event!({
          type: 'session.idle',
          sessionID: 'ses_prov_nothing',
          id: `${POLL_EVENT_PREFIX}1`,
        } as never);
        const ledger = sessionStatePaths(
          join(root, '.opencode', 'goals'),
          'ses_prov_nothing',
        ).ledgerPath;
        expect(
          await readWalEntries(ledger),
          'an idle with nothing to re-arm wrote a ledger entry',
        ).toEqual([]);
      } finally {
        await hooks.dispose?.();
      }
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
});

for (const stopPath of ['slash', 'chat', 'terminal'] as const) {
  test(`${stopPath} stopping a recovered goal stays stopped after idle and disk recovery`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'recovery-owned-stop-'));
    let hooks: Awaited<ReturnType<typeof GoalsPlugin>> | undefined;
    try {
      await seedRunningGoal(directory, RECOVERY_SESSION);
      hooks = await GoalsPlugin({directory}, {idlePoller: false});
      const runtime = (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
      const machine = runtime.sessionGoals.get(RECOVERY_SESSION)![0];
      expect(machine.state.stopReason).toBe('recovery');
      await hooks['command.execute.before']!(
        {command: 'goal', sessionID: RECOVERY_SESSION, arguments: 'status'},
        {parts: []},
      );
      if (stopPath === 'slash') {
        await hooks['command.execute.before']!(
          {command: 'goal', sessionID: RECOVERY_SESSION, arguments: 'pause'},
          {parts: []},
        );
      } else if (stopPath === 'chat') {
        await hooks['chat.message']!(
          {sessionID: RECOVERY_SESSION, messageID: 'stop-recovered'},
          {parts: [{type: 'text', text: 'stop'}]},
        );
      } else {
        await hooks.event!({
          type: 'session.execution.interrupted',
          sessionID: RECOVERY_SESSION,
          id: 'terminal-recovered',
        });
      }
      const reason =
        stopPath === 'terminal' ? 'execution interrupted' : 'explicit pause';
      await hooks.event!({
        type: 'session.idle',
        sessionID: RECOVERY_SESSION,
        id: 'idle-after-recovery-stop',
      });
      expect(machine.state.status).toBe('paused');
      expect(machine.state.stopReason).toBe(reason);
      await hooks.dispose?.();
      hooks = undefined;
      const paths = sessionStatePaths(
        join(directory, '.opencode', 'goals'),
        RECOVERY_SESSION,
      );
      const entries = await readWalEntries(paths.ledgerPath);
      expect(
        entries.some(
          entry =>
            entry.transition.fromStatus === 'paused' &&
            entry.transition.toStatus === 'paused' &&
            entry.transition.stopReason === reason,
        ),
      ).toBe(true);
      const recovered = await recoverState(paths.statePath, paths.ledgerPath);
      expect(recovered.goals[0].status).toBe('paused');
      expect(recovered.goals[0].stopReason).toBe(reason);
    } finally {
      await hooks?.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}
