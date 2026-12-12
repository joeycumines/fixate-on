/**
 * Status dashboard formatters: goal lists, token gauges, and history timelines.
 *
 * All formatting functions are pure transformations from snapshots to text/sections,
 * with relative timestamps rendered against the active system clock.
 */

import {TERMINAL_STATUSES} from './goal-types.ts';
import type {GoalTuiSnapshot} from './tui-state.ts';
import {
  formatNumber,
  formatRelativeTime,
  PRODUCT_DISPLAY_NAME,
} from './tui-components.ts';
import {
  computeAnalytics,
  formatAnalyticsSummary,
  formatBudgetWarning,
} from './tui-analytics.ts';
import {brakeCeiling, brakeCeilingFormatted} from './brake-format.ts';
import {
  USER_INTERVENTION_STOP_REASON,
  isSelfResolvingStop,
  statusTag,
  stopReasonLabel,
} from './status-label.ts';

/**
 * A section of the dashboard. Each section has a title (header) and text
 * (body). The TUI renders these as titled panels in a modal dialog.
 */
export interface DashboardSection {
  title: string;
  text: string;
}

/** Greedy word-wrap for cockpit text; never splits words, keeps indent on continuation lines. */
export function wrapText(
  text: string,
  width: number,
  continuationIndent = '',
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [text];
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && candidate.length > width) {
      lines.push(current);
      current = continuationIndent + word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Checks whether a goal belongs to a session other than the active one.
 * When `activeSessionID` is null (ownership unknown), returns false.
 */
export function isForeignGoal(
  goal: GoalTuiSnapshot,
  activeSessionID: string | null,
): boolean {
  return activeSessionID !== null && goal.sessionID !== activeSessionID;
}

/** The owning session id, in full: truncated labels cannot tell two sessions apart. */
export function foreignSessionLabel(goal: GoalTuiSnapshot): string {
  return goal.sessionID;
}

/**
 * Generates an informational message when displaying goals belonging to other sessions.
 * Returns null if the goal list only contains goals from the active session.
 */
export function fallbackNotice(
  goals: GoalTuiSnapshot[],
  activeSessionID: string | null,
): string | null {
  if (activeSessionID === null) return null;
  const foreign = goals.filter(g => isForeignGoal(g, activeSessionID));
  if (foreign.length === 0) return null;
  const mine = goals.length - foreign.length;
  return mine === 0
    ? `This session has no goals. Showing ${foreign.length} from other sessions.`
    : `Showing ${foreign.length} from other sessions alongside this session's ${mine}.`;
}

/** Formats a goal item into title and description lines for list rendering. */
export function goalListRow(
  goal: GoalTuiSnapshot,
  index: number,
  activeSessionID: string | null,
): {title: string; description: string} {
  const foreign = isForeignGoal(goal, activeSessionID);
  return {
    title: `${index + 1}. [${statusTag(goal.status, goal.stopReason)}] ${goal.condition.substring(0, 60)}`,
    description:
      (foreign
        ? `Another session (${foreignSessionLabel(goal)}) | `
        : activeSessionID === null
          ? `Session: ${foreignSessionLabel(goal)} | `
          : '') +
      `Tokens: ${goal.totalTokens}/${brakeCeiling(goal.maxTokens)} Turns: ${goal.turnCount}/${brakeCeiling(goal.maxTurns)}` +
      (isSelfResolvingStop(goal.status, goal.stopReason)
        ? ` | ${stopReasonLabel(goal.stopReason)}`
        : ''),
  };
}

export function terminalCardHint(
  goal: GoalTuiSnapshot,
  commandName: string | null,
): string | undefined {
  if (TERMINAL_STATUSES.has(goal.status))
    return commandName
      ? `This goal has ended. Use /${commandName} clear ${goal.goalId} to remove it.`
      : 'This goal has ended. Check the goal in focus before using Clear.';
  return undefined;
}

function sessionLabel(
  goal: GoalTuiSnapshot,
  activeSessionID: string | null,
): string | undefined {
  if (goal.sessionID === activeSessionID) return;
  const annotation = activeSessionID === null ? 'read only' : 'another session';
  return `  Session:    ${foreignSessionLabel(goal)} (${annotation})`;
}

function cardStopReason(
  goal: GoalTuiSnapshot,
  commandName: string | null,
  owner?: string,
) {
  const reason = stopReasonLabel(goal.stopReason, commandName, goal.status);
  if (
    !commandName ||
    goal.status !== 'paused' ||
    goal.stopReason !== USER_INTERVENTION_STOP_REASON
  )
    return reason;
  return `${owner ? 'Open the owning session first. ' : ''}${reason} ${goal.goalId}`;
}

export function newGoalHint(commandName: string | null): string {
  return commandName
    ? `Use /${commandName} <condition> to set one.`
    : 'Use Add Goal in the command palette.';
}

/** Disambiguate siblings even when the host clips the objective and description. */
export function focusGoalOption(
  goal: GoalTuiSnapshot,
  index: number,
  goals: readonly GoalTuiSnapshot[],
) {
  const tag = statusTag(goal.status, goal.stopReason);
  const prefix =
    goals.length > 1
      ? `[${tag}] ${goal.goalId.substring(0, 8)} `
      : isSelfResolvingStop(goal.status, goal.stopReason)
        ? `[${tag}] `
        : '';
  return {
    title: `${index + 1}. ${prefix}${goal.condition}`,
    value: goal.goalId,
    description: `Status: ${tag}`,
  };
}

/**
 * The dashboard's goal-steering buttons, as a pure function over a store.
 * With no goal of this view's session on screen the buttons do nothing
 * rather than steering a goal the user is not looking at.
 *
 * @param targetSessionID the session the rows are drawn for.
 */
export function dashboardGoalActions(
  store: {
    getFocused: (id: string) => GoalTuiSnapshot | undefined;
    getAllSnapshots: () => GoalTuiSnapshot[];
  },
  targetSessionID: () => string | null,
  send: (command: string) => void,
): {onPause: () => void; onResume: () => void; onClear: () => void} {
  const withTarget = (verb: string) => () => {
    const goal = resolveFocusedGoal(store, targetSessionID());
    if (goal && (verb === 'clear' || !TERMINAL_STATUSES.has(goal.status)))
      send(`${verb} ${goal.goalId}`);
  };
  return {
    onPause: withTarget('pause'),
    onResume: withTarget('resume'),
    onClear: withTarget('clear'),
  };
}

/** Advertise operations on the currently displayed session only. */
export function dashboardFooterText(
  target: Pick<GoalTuiSnapshot, 'status'> | null,
  dashboardChord: string,
  pauseChord: string,
  resumeChord: string,
  clearChord: string,
  dismissal: string,
): string {
  const nav = `${dashboardChord} dashboard | ${dismissal}`;
  if (!target) return nav;
  if (TERMINAL_STATUSES.has(target.status))
    return `${clearChord} clear | ${nav}`;
  return `${pauseChord} pause | ${resumeChord} resume | ${clearChord} clear | ${nav}`;
}

/**
 * Determines which goal the focus pointer should target for a given session.
 * Never targets a goal owned by another session.
 */
export function resolveFocusedGoal(
  store: {
    getFocused: (id: string) => GoalTuiSnapshot | undefined;
    getAllSnapshots: () => GoalTuiSnapshot[];
  },
  sessionID: string | null,
): GoalTuiSnapshot | null {
  if (sessionID === null) return null;
  return (
    store.getFocused(sessionID) ??
    store
      .getAllSnapshots()
      .filter(g => !isForeignGoal(g, sessionID))
      .at(-1) ??
    null
  );
}

export function resolveFocusedGoalId(
  store: Parameters<typeof resolveFocusedGoal>[0],
  sessionID: string | null,
): string | null {
  return resolveFocusedGoal(store, sessionID)?.goalId ?? null;
}

/** Show the terms a user would accept, including an explicit removal. */
export function proposalLines(
  proposal: NonNullable<GoalTuiSnapshot['pendingProposal']>,
): string[] {
  const lines = [
    `Pending proposal [${proposal.proposalId}]: ${proposal.reason}`,
  ];
  if (proposal.objective) lines.push(`  Objective: ${proposal.objective}`);
  if (proposal.successCriteria !== undefined)
    lines.push(`  Success criteria: ${proposal.successCriteria || '(remove)'}`);
  if (proposal.constraints !== undefined)
    lines.push(`  Constraints: ${proposal.constraints || '(remove)'}`);
  if (Array.isArray(proposal.artifactPointers))
    lines.push(
      `  Artifacts: ${proposal.artifactPointers.join(', ') || '(remove)'}`,
    );
  return lines;
}

/**
 * The lines the v2 dashboard renders on one goal's card.
 */
export interface GoalCardLine {
  text: string;
  /** Rendered in the theme's subdued colour: explanatory, not the status itself. */
  subdued?: boolean;
}

export function goalCardLines(
  goal: GoalTuiSnapshot,
  activeSessionID: string | null,
  commandName: string | null = 'goal',
): GoalCardLine[] {
  const lines: GoalCardLine[] = [];
  lines.push({text: `Objective: ${goal.condition}`});
  // The status line index is fixed at 1 so consumers can reliably apply status-based styling.
  lines.push({
    text: `  Status:     ${statusTag(goal.status, goal.stopReason)}`,
  });
  const owner = sessionLabel(goal, activeSessionID);
  if (owner) lines.push({subdued: true, text: owner});
  if (goal.stopReason) {
    lines.push({
      subdued: true,
      text: `  Stop:       ${cardStopReason(goal, commandName, owner)}`,
    });
  }
  const hint = terminalCardHint(goal, commandName);
  if (hint && !owner) lines.push({subdued: true, text: hint});
  if (!hint && goal.pendingProposal)
    lines.push({text: `  Pending proposal: ${goal.pendingProposal.reason}`});
  lines.push({text: `  ${tokenGauge(goal.totalTokens, goal.maxTokens)}`});
  lines.push({
    text: `  Turns:      ${goal.turnCount}/${brakeCeiling(goal.maxTurns)}`,
  });
  return lines;
}

// Both views must stay below 100% until the limit is reached.
function usagePercent(used: number, max: number): number {
  return max > 0 ? Math.floor((used * 100) / max) : 0;
}

function tokenGauge(used: number, max: number): string {
  const pct = usagePercent(used, max);
  const compact = (n: number): string =>
    n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
  return `Tokens: ${pct}%  ${compact(used)} / ${brakeCeilingFormatted(max, compact)}`;
}

/**
 * Formats a complete goal status dashboard from a list of goal snapshots.
 * Returns an array of DashboardSection objects for structured rendering.
 */
export function formatGoalStatusDashboard(
  goals: GoalTuiSnapshot[],
  activeSessionID: string | null = null,
  commandName: string | null = 'goal',
): DashboardSection[] {
  if (goals.length === 0) {
    return [
      {
        title: PRODUCT_DISPLAY_NAME,
        text: `No active goals. ${newGoalHint(commandName)}`,
      },
    ];
  }

  const sections: DashboardSection[] = [];

  const notice = fallbackNotice(goals, activeSessionID);
  if (notice) {
    sections.push({title: 'Sessions shown', text: notice});
  }

  for (const goal of goals) {
    const lines: string[] = [];
    lines.push(
      ...wrapText(`  Objective:  ${goal.condition}`, 96, '              '),
    );
    lines.push(`  Status:     ${statusTag(goal.status, goal.stopReason)}`);

    const owner = sessionLabel(goal, activeSessionID);
    if (owner) lines.push(owner);

    if (goal.stopReason) {
      lines.push(`  Stop:       ${cardStopReason(goal, commandName, owner)}`);
    }
    if (goal.blockedReason) {
      lines.push(`  Blocked:    ${goal.blockedReason}`);
    }

    lines.push('');
    lines.push(formatTokenGauge(goal.totalTokens, goal.maxTokens));
    // A non-positive limit indicates that braking limits are disabled.
    lines.push(
      `  Turns:      ${goal.turnCount} / ${brakeCeiling(goal.maxTurns)}`,
    );

    if (goal.usage.costKnown && goal.usage.cost > 0) {
      lines.push(`  Cost:       $${goal.usage.cost.toFixed(4)}`);
    }

    const analytics = computeAnalytics(goal);
    const analyticsLine = formatAnalyticsSummary(analytics);
    if (analyticsLine) {
      lines.push(`  Analytics: ${analyticsLine}`);
    }
    const warning = formatBudgetWarning(analytics);
    if (warning) {
      lines.push(`  ${warning}`);
    }

    if (goal.pendingProposal && !TERMINAL_STATUSES.has(goal.status))
      lines.push('', ...proposalLines(goal.pendingProposal));
    if (goal.lastCheckpoint) {
      lines.push('');
      lines.push(`  Checkpoint: ${goal.lastCheckpoint.summary}`);
      lines.push(
        `             ${formatRelativeTime(goal.lastCheckpoint.timestamp)}`,
      );
    }

    if (goal.history.length > 0) {
      lines.push('');
      lines.push(formatHistoryList(goal.history));
    }

    sections.push({
      title: `Goal: ${goal.goalId.substring(0, 8)}`,
      text: lines.join('\n'),
    });
  }

  return sections;
}

/**
 * Formats a visual token usage gauge.
 *
 * Example: "  Tokens: 50%  100,000 / 200,000"
 */
export function formatTokenGauge(used: number, max: number): string {
  const percentage = usagePercent(used, max);
  const maxLabel = max > 0 ? formatNumber(max) : 'unlimited';
  return `  Tokens: ${percentage}%  ${formatNumber(used)} / ${maxLabel}`;
}

// History entries whose type is not "mutation" are state-machine transitions
// (active/paused/blocked/complete/budgetLimited/finalizing) or named events
// (retraction) — always user-meaningful. "mutation" entries are bookkeeping by
// default and only surface when their detail matches a human-authored or
// lifecycle-critical action. This keeps internal per-turn tracking (execution
// context captures, usage/claim updates) out of user-facing views while
// preserving complete state in the persistence ledger.
const MUTATION_SIGNAL_PREFIXES: ReadonlyArray<string> = [
  'User ',
  'Human ',
  'Accepted proposal',
  'Rejected proposal',
  'Proposed term changes',
  'Recorded claim',
  'Loaded from persisted state',
  'Paused because',
  'Backgrounded',
  'Queued goal',
  'Started an ordered sequence',
  'Pressure rung',
];

export function isSignalHistoryEntry(
  entry: Readonly<{type: string; detail: string}>,
): boolean {
  if (entry.type === 'tracking') return false;
  if (entry.type !== 'mutation') return true;
  return MUTATION_SIGNAL_PREFIXES.some(prefix =>
    entry.detail.startsWith(prefix),
  );
}

/**
 * Formats lifecycle and human-authored history events, excluding noisy bookkeeping mutations.
 * Events are ordered chronologically with the most recent last. Full history is rendered
 * without truncation, relying on the host terminal's scroll buffer.
 */
export function formatHistoryList(
  history: ReadonlyArray<
    Readonly<{type: string; detail: string; timestamp: number}>
  >,
): string {
  const signals = history.filter(isSignalHistoryEntry);
  if (signals.length === 0) {
    return '  History: (no lifecycle events)';
  }
  const lines: string[] = ['  History:'];
  for (const entry of signals) {
    const time = formatRelativeTime(entry.timestamp);
    lines.push(`    [${entry.type}] ${entry.detail} (${time})`);
  }
  return lines.join('\n');
}
