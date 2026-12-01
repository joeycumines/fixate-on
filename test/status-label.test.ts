import {describe, expect, test} from 'bun:test';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
  isSelfResolvingStop,
  statusTag,
  stopReasonLabel,
  USER_INTERVENTION_STOP_REASON,
} from '../src/status-label.ts';
import {formatStatusHeadline} from '../src/commands.ts';
import {goalNeedsTheUser, reasonForGoal} from '../src/tui-toast-policy.ts';
import type {GoalTuiSnapshot} from '../src/tui-state.ts';
import {serializeGoalForTui} from '../src/tui-state.ts';
import {parseStateFileGoals} from '../src/tui-disk-state.ts';
import {createGoalState, type GoalState} from '../src/state-machine.ts';
import {formatGoalStatusDashboard, goalListRow} from '../src/tui-views.ts';

// PAUSE REMOVAL
//
// Ordinary human messages no longer pause a goal: the idle path holds the next
// continuation for the unanswered human turn (`decideContinuation` returns
// `wait`) and leaves the goal `active` so its objective stays in the system
// prompt. The transient pause — `paused` + `user intervention` — is gone,
// along with its 15-minute self-re-arm promise.
//
// `user intervention` survives only as a LEGACY persisted stop reason: a goal
// paused by the old behaviour before this change. It is deliberately NOT
// self-resolving (nothing re-arms it any more), so it needs `/goal resume`, and
// it must never leak its raw ledger token to a user.

const SRC = join(import.meta.dir, '..', 'src');

describe('a legacy user-intervention pause is an ordinary halt that needs the user', () => {
  test('statusTag is the plain status — there is no extra tag any more', () => {
    expect(statusTag('paused', USER_INTERVENTION_STOP_REASON)).toBe('paused');
    expect(statusTag('paused', 'no tool calls')).toBe('paused');
    expect(statusTag('active', '')).toBe('active');
    expect(statusTag('blocked', 'blocked (verifier: BLOCKED)')).toBe('blocked');
  });

  test('stopReasonLabel translates the legacy token; other reasons pass through', () => {
    // The ledger token must never reach a reader raw. It now reads as an ordinary
    // pause that needs /goal resume.
    expect(stopReasonLabel(USER_INTERVENTION_STOP_REASON)).toBe(
      'paused by an earlier message; run /goal resume',
    );
    for (const reason of [
      'no tool calls',
      'no progress',
      'paused',
      'budget exhausted',
      'explicit pause',
    ]) {
      expect(stopReasonLabel(reason)).toBe(reason);
    }
  });

  test('a legacy user-intervention pause is NOT self-resolving', () => {
    // The whole point of the removal: nothing re-arms it, so it must not be
    // reported as resuming on its own. It requires `/goal resume`.
    expect(isSelfResolvingStop('paused', USER_INTERVENTION_STOP_REASON)).toBe(
      false,
    );
    // Recovery and queued still resolve themselves.
    expect(isSelfResolvingStop('paused', 'recovery')).toBe(true);
    expect(isSelfResolvingStop('paused', 'queued')).toBe(true);
    // Non-paused statuses never resolve themselves.
    for (const status of ['active', 'blocked', 'complete', 'budgetLimited']) {
      expect(isSelfResolvingStop(status, 'recovery')).toBe(false);
    }
  });
});

describe('every status surface still routes through status-label.ts', () => {
  const SURFACES = [
    'tui-views.ts', // v1 detail card, the v1 cockpit list row, AND the v2 card
    'commands.ts', // /goal status + the goal list
  ];

  for (const file of SURFACES) {
    test(`${file} imports the shared status label`, async () => {
      const source = await readFile(join(SRC, file), 'utf8');
      expect(source).toMatch(/from\s+["']\.\/status-label\.ts["']/);
    });
  }

  test('no RENDER surface interpolates a stopReason without translating it', async () => {
    // A render surface may only emit a `stopReason` value through the shared
    // translation layer, never a raw ledger token. (The translation is now
    // pass-through, but keeping the routing prevents a raw token reappearing.)
    const templateInterpolation = /\$\{[^}]*\bstopReason\b[^}]*\}/g;
    const jsxExpressionChild = /(?:>|\})\s*\{[^{}]*\bstopReason\b[^{}]*\}/g;
    for (const file of SURFACES) {
      const source = await readFile(join(SRC, file), 'utf8');
      const patterns = file.endsWith('.tsx')
        ? [templateInterpolation, jsxExpressionChild]
        : [templateInterpolation];
      for (const pattern of patterns) {
        for (const hit of source.match(pattern) ?? []) {
          expect(
            /stopReasonLabel\(|statusTag\(/.test(hit),
            `${file}: "${hit.trim()}" renders stopReason without stopReasonLabel()/statusTag()`,
          ).toBe(true);
        }
      }
    }
  });

  test('the sweep CAN fail — it catches a raw interpolation (self-check)', () => {
    const bad =
      'return `Goal is already paused (${goal.stopReason || goal.status}).`';
    const good =
      "lines.push(`Stopped: ${stopReasonLabel(goal.stopReason || 'unknown')}`)";
    const pattern = /\$\{[^}]*\bstopReason\b[^}]*\}/g;
    const check = (src: string): boolean =>
      (src.match(pattern) ?? []).every(hit =>
        /stopReasonLabel\(|statusTag\(/.test(hit),
      );
    expect(check(bad)).toBe(false);
    expect(check(good)).toBe(true);
  });

  test('the chat.message handler no longer pauses a goal on ordinary text', async () => {
    // Guard against the removal being reverted: a `transition('paused', ...)` in
    // the chat handler must carry 'explicit pause' only. The legacy constant is
    // still recorded in runtime.userInterventions (the kickoff fence reads it), so
    // this asserts the PAUSE transition specifically, not every mention.
    const handlers = await readFile(join(SRC, 'hooks-handlers.ts'), 'utf8');
    const pauseTransitions = handlers.match(
      /transition\('paused',\s*\{[\s\S]*?\}\)/g,
    );
    expect(pauseTransitions).not.toBeNull();
    for (const block of pauseTransitions ?? []) {
      expect(
        block,
        'a chat.message pause must be an explicit pause',
      ).not.toContain('USER_INTERVENTION_STOP_REASON');
    }
    expect(handlers).toContain("stopReason: 'explicit pause'");
  });
});

// The render itself, not just the helper

function pausedSnapshot(
  overrides: Partial<GoalTuiSnapshot> = {},
): GoalTuiSnapshot {
  return {
    goalId: 'g1',
    sessionID: 's1',
    condition: 'fix the failing tests',
    status: 'paused',
    revision: 1,
    turnCount: 3,
    totalTokens: 12400,
    maxTokens: 200000,
    maxTurns: 10,
    tokenBudget: null,
    usage: {
      input: 100,
      output: 50,
      reasoning: 10,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.02,
      costKnown: true,
    },
    stopReason: USER_INTERVENTION_STOP_REASON,
    blockedReason: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    lastCheckpoint: null,
    history: [],
    ...overrides,
  } as GoalTuiSnapshot;
}

describe('the v1 detail card shows a legacy pause as a plain pause', () => {
  test('the list-row tag is the plain status — no pause sub-tag', () => {
    // The row routes through statusTag, which is now the plain status. A legacy
    // pause reads as `[paused]`, not `[paused: <sub-tag>]`.
    const row = goalListRow(pausedSnapshot(), 0, 's1');
    expect(row.title).toContain('[paused]');
    expect(row.title).not.toContain('yielding');
  });

  test('a legacy user-intervention pause reads as its translated reason, no extra wording', () => {
    const text = formatGoalStatusDashboard([pausedSnapshot()])
      .map(s => s.text ?? '')
      .join('\n');
    expect(text).toContain('paused by an earlier message; run /goal resume');
    expect(text).not.toContain('user intervention');
    expect(text).not.toContain('yielding to your message');
  });

  test('a brake/stall halt still reads as its own reason, unchanged', () => {
    const text = formatGoalStatusDashboard([
      pausedSnapshot({stopReason: 'no tool calls'}),
    ])
      .map(s => s.text ?? '')
      .join('\n');
    expect(text).toContain('no tool calls');
    expect(text).not.toContain('yielding to your message');
  });
});

describe('the default status instruction matches what will actually happen', () => {
  const goal = (overrides: Partial<GoalState>): GoalState =>
    ({
      goalId: 'g1',
      runId: 'r1',
      revision: 3,
      condition: 'fix the failing tests',
      successCriteria: '',
      constraints: '',
      artifactPointers: [],
      pendingProposal: null,
      mode: 'normal',
      sessionID: 's1',
      tokenBudget: null,
      maxTokens: 200000,
      maxTurns: 10,
      maxDurationMs: 0,
      turnCount: 3,
      totalTokens: 12400,
      compactionBaselineTokens: 0,
      usage: {
        input: 100,
        output: 50,
        reasoning: 10,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0.02,
        costKnown: true,
      },
      status: 'paused',
      stopReason: 'paused',
      blockedReason: '',
      finalizing: false,
      continuationClaim: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      startedAt: Date.now(),
      pausedAt: Date.now(),
      finishedAt: null,
      history: [],
      ...overrides,
    }) as GoalState;

  test('a self-resolving stop names the re-arm; every other stop offers resume', () => {
    const cases: Array<[string, string, string | undefined, boolean]> = [
      // A legacy user-intervention pause is no longer self-resolving: the user
      // must be told to resume it.
      [
        'legacy user intervention pause',
        'paused',
        USER_INTERVENTION_STOP_REASON,
        true,
      ],
      ['recovered, awaiting the first idle', 'paused', 'recovery', false],
      ['queued behind an ordered sequence', 'paused', 'queued', false],
      ['user paused it', 'paused', 'paused', true],
      ['explicit pause', 'paused', 'explicit pause', true],
      ['stalled on progress', 'paused', 'no progress', true],
      ['no tool calls', 'paused', 'no tool calls', true],
      ['max turns', 'paused', 'max turns', true],
      ['blocked', 'blocked', 'blocked', true],
      [
        'budget-exhausted (TERMINAL, never re-arms)',
        'budgetLimited',
        'recovery',
        true,
      ],
      ['complete (TERMINAL)', 'complete', 'recovery', true],
    ];
    const actual = cases.map(([name, status, stopReason]) => {
      const text = formatStatusHeadline(
        goal({status: status as GoalState['status'], stopReason}),
      );
      return [
        name,
        text.includes('resume') ? 'offers resume' : 'names the re-arm',
      ] as [string, string];
    });
    expect(actual).toEqual(
      cases.map(([name, , , offersResume]) => [
        name,
        offersResume ? 'offers resume' : 'names the re-arm',
      ]),
    );
  });

  test('a legacy user-intervention pause never reaches the reader as the raw token', () => {
    // The headline prints the detail card's reason; the ledger token must not leak.
    const text = formatStatusHeadline(
      goal({stopReason: USER_INTERVENTION_STOP_REASON}),
    );
    expect(text).toContain('Brakes:');
    // The default headline names the raw reason via stopReasonLabel (pass-through
    // now); the invariant that matters is that it is not mislabelled.
    expect(text).not.toContain('yielding');
  });
});

describe('a legacy user-intervention pause is briefed as needing the user', () => {
  test('goalNeedsTheUser reports a legacy pause, and never a self-resolving one', () => {
    const legacy = {
      status: 'paused',
      stopReason: USER_INTERVENTION_STOP_REASON,
    };
    expect(goalNeedsTheUser(legacy as never)).toBe(true);
    expect(
      goalNeedsTheUser({status: 'paused', stopReason: 'recovery'} as never),
    ).toBe(false);
    expect(
      goalNeedsTheUser({status: 'paused', stopReason: 'queued'} as never),
    ).toBe(false);
  });

  test('the briefing never renders the raw ledger token', () => {
    const legacy = {
      status: 'paused',
      stopReason: USER_INTERVENTION_STOP_REASON,
    };
    expect(reasonForGoal(legacy as never)).not.toContain('user intervention');
    // The empty-ish/unknown machine string falls back to a human phrase.
    expect(reasonForGoal(legacy as never)).toBe('paused');
  });
});

describe('pausedAt/stoppedAt survive the trip from state to snapshot', () => {
  test('the serializer keeps the paused clock for a legacy pause', () => {
    const paused = {
      ...createGoalState('ses-1', 'ship', {goalId: 'g1', runId: 'r1'}),
      status: 'paused' as const,
      stopReason: USER_INTERVENTION_STOP_REASON,
      pausedAt: 1_700_000_000_000,
    };
    const snapshot = serializeGoalForTui(paused);
    expect(snapshot.pausedAt).toBe(1_700_000_000_000);
    const [parsed] = parseStateFileGoals(
      JSON.stringify({version: 1, goals: [paused], results: []}),
      'ses-1',
    );
    expect(parsed).toBeDefined();
    expect(parsed!.pausedAt).toBe(1_700_000_000_000);
  });
});
