/**
 * Output formatters for /goal commands: status headlines, detailed statuses,
 * usage metrics, history, list, and result views.
 */

import type {GoalLifecycleEvent, GoalState} from './state-machine.ts';
import {awaitsPromotion, TERMINAL_STATUSES} from './goal-types.ts';
import type {GoalResult} from './persistence.ts';
import {
  claimQualityLabel,
  describeVerifier,
  unattestedReason,
} from './claim-vocabulary.ts';
import {
  chargedTokens,
  contextLimitReached,
  contextTokens,
} from './accounting.ts';
import {isSignalHistoryEntry, proposalLines} from './tui-views.ts';
import {formatRelativeTime} from './tui-components.ts';
import {brakeCeiling, brakeCeilingFormatted} from './brake-format.ts';
import {
  isSelfResolvingStop,
  statusTag,
  stopReasonLabel,
} from './status-label.ts';

/**
 * Formats a mode-aware header for command output.
 */
export function formatCommandHeader(
  hasTui: boolean,
  subcommand: string,
): string {
  const prefix = hasTui ? TUI_MODE_HEADER : SERVER_MODE_HEADER;
  return `${prefix} /${subcommand}`;
}

/** A quoted header in the middle of ordinary steering is not a receipt. */
export function isCommandReceipt(text: string): boolean {
  return (
    text.startsWith(`${SERVER_MODE_HEADER} /`) ||
    text.startsWith(`${TUI_MODE_HEADER} /`)
  );
}

type LastClaim = GoalState['lastClaim'];

/**
 * Generates a human-readable sentence summarizing the completion claim outcome.
 * Uses shared claim vocabulary definitions from `src/claim-vocabulary.ts`.
 */
export function claimSentence(claim: LastClaim): string {
  if (!claim) return '';
  switch (claim.outcome.status) {
    case 'verified-complete': {
      // Uses "attested" to match the formal claim vocabulary status.
      const by = describeVerifier(claim.check);
      return `Done — attested by ${by === 'no verifier' ? 'an unnamed verifier' : by}.`;
    }
    case 'unverifiable-claim':
      return `Done, but no attestation could be obtained (${unattestedReason(claim)}).`;
    case 'claim-refuted':
      return `Not done yet — the check disagreed${claim.outcome.detail ? `: ${claim.outcome.detail}` : ''}.`;
    case 'blocked-acknowledged':
      return 'Paused as blocked — waiting for you.';
    default:
      return '';
  }
}

const STATE_SENTENCES: Record<string, string> = {
  active: 'Working',
  finalizing: 'Wrapping up the current step',
  paused: 'Paused',
  blocked: 'Paused as blocked',
  budgetLimited: 'Stopped — token budget exhausted',
  complete: 'Complete',
};

/** A claim survives retries and resume. Only the current state can say the
 * goal is done or waiting for the user. Keep the full history in verbose output. */
function currentClaim(goal: GoalState): string {
  const claim = goal.lastClaim;
  if (!claim) return '';
  if (
    claim.outcome.status === 'blocked-acknowledged' &&
    goal.status !== 'blocked'
  )
    return '';
  if (goal.status !== 'complete') {
    if (claim.outcome.status === 'verified-complete') return '';
    if (claim.outcome.status === 'unverifiable-claim')
      return `Completion is unconfirmed because no attestation could be obtained (${unattestedReason(claim)}).`;
  }
  return claimSentence(claim);
}

function brakesLine(goal: GoalState): string {
  const turns = `${goal.turnCount}/${brakeCeiling(goal.maxTurns)} turns`;
  const tokens = `${contextTokens(goal).toLocaleString()}/${brakeCeilingFormatted(goal.maxTokens, n => n.toLocaleString())} ctx tokens`;
  return `Brakes: ${turns} | ${tokens}`;
}

export function contextLimitGuidance(
  goal: Readonly<GoalState>,
  commandName: string,
): string {
  if (TERMINAL_STATUSES.has(goal.status) || !contextLimitReached(goal))
    return '';
  return `Context limit reached. Resume keeps this usage. Start a new session for fresh context, or focus this goal and replace it with \`/${commandName} <objective> --max-tokens <n>\` using a limit above current usage.`;
}

export function terminalGuidance(
  goal: Readonly<GoalState>,
  commandName: string,
) {
  return `Run \`/${commandName} clear ${goal.goalId}\` to remove this goal. To create a new goal alongside any others, use \`/${commandName} add <objective>\`.`;
}

/**
 * Formats a concise status summary for default display without internal jargon.
 */
export function formatStatusHeadline(
  goal: GoalState,
  commandName = 'goal',
  queueHint?: string,
): string {
  const state =
    goal.status === 'active' && goal.promptFailures > 0
      ? 'Active — last attempt failed'
      : (STATE_SENTENCES[goal.status] ?? `State: ${goal.status}`);
  const claim = currentClaim(goal);
  const lines: string[] = [
    claim
      ? `${state}. ${claim}\nObjective: ${goal.condition}`
      : `${state}: ${goal.condition}`,
  ];
  const limit = contextLimitGuidance(goal, commandName);
  lines.push(brakesLine(goal));
  if (!goal.lastClaim && goal.status === 'complete') {
    lines.push('Done, but no attestation could be obtained.');
  }
  if (goal.pendingProposal && !TERMINAL_STATUSES.has(goal.status)) {
    lines.push(
      `Pending proposal awaiting your receipt: run /${commandName} accept or /${commandName} reject.`,
    );
  }
  if (TERMINAL_STATUSES.has(goal.status)) {
    lines.push(
      `${terminalGuidance(goal, commandName)} Details in /${commandName} status --verbose.`,
    );
  } else if (isSelfResolvingStop(goal.status, goal.stopReason)) {
    // Avoid prompting "resume" if the stop is self-resolving; calling resume resets turnCount mid-turn.
    lines.push(
      `${queueHint ?? stopReasonLabel(goal.stopReason, commandName, goal.status)} Detail: /${commandName} status --verbose`,
    );
    if (limit) lines.push(limit);
  } else if (limit) {
    lines.push(limit);
  } else if (goal.status === 'active' || goal.status === 'finalizing') {
    lines.push(
      `Next: keep working toward the objective; the loop continues on idle. Detail: /${commandName} status --verbose`,
    );
  } else {
    lines.push(
      `Run /${commandName} resume to continue or /${commandName} clear ${goal.goalId} to discard this goal. Details in /${commandName} status --verbose.`,
    );
  }
  return lines.join('\n');
}

export function formatStatus(
  goal: GoalState,
  commandName = 'goal',
  opts?: {verbose?: boolean; queueHint?: string},
): string {
  if (opts?.verbose === false)
    return formatStatusHeadline(goal, commandName, opts.queueHint);
  const now =
    goal.finishedAt ?? (goal.pausedAt > 0 ? goal.pausedAt : Date.now());
  const elapsed = Math.max(
    0,
    Math.round((now - (goal.startedAt || now)) / 1000),
  );
  let statusLabel =
    goal.status === 'active'
      ? 'Active goal'
      : `Goal (status: ${statusTag(goal.status, goal.stopReason)})`;
  if (goal.status === 'complete') {
    if (goal.lastClaim?.outcome.status === 'unverifiable-claim') {
      statusLabel = `Goal (status: complete [unattested: ${unattestedReason(goal.lastClaim)}])`;
    } else if (goal.lastClaim?.outcome.status === 'verified-complete') {
      const by = describeVerifier(goal.lastClaim.check);
      statusLabel =
        by === 'no verifier'
          ? 'Goal (status: complete [attested])'
          : `Goal (status: complete [attested by ${by}])`;
    }
  }
  const lines: string[] = [`${statusLabel}: ${goal.condition}`];

  if (goal.successCriteria)
    lines.push(`Success criteria: ${goal.successCriteria}`);
  if (goal.constraints) lines.push(`Constraints: ${goal.constraints}`);
  if (goal.artifactPointers && goal.artifactPointers.length > 0) {
    lines.push(`Artifact pointers: ${goal.artifactPointers.join(', ')}`);
  }
  if (goal.mode && goal.mode !== 'normal') lines.push(`Mode: ${goal.mode}`);

  lines.push(
    `Auto-continues sent: ${goal.turnCount}/${brakeCeiling(goal.maxTurns)}`,
    `Context tokens: ${contextTokens(goal).toLocaleString()}/${brakeCeilingFormatted(goal.maxTokens, n => n.toLocaleString())}`,
  );
  if (goal.compactionBaselineTokens > 0)
    lines.push(
      `Since compaction: ${goal.totalTokens.toLocaleString()} context tokens`,
    );

  if (typeof goal.tokenBudget === 'number' && goal.tokenBudget > 0) {
    const used = chargedTokens(goal.usage);
    const remaining = Math.max(0, goal.tokenBudget - used);
    lines.push(
      `Token budget: ${used.toLocaleString()}/${goal.tokenBudget.toLocaleString()} charged (${remaining.toLocaleString()} remaining)`,
    );
  }

  lines.push(
    formatUsage(goal.usage),
    `Elapsed: ${elapsed}s/${brakeCeilingFormatted(goal.maxDurationMs, n => Math.round(n / 1000) + 's')}`,
  );

  if (goal.lastProgressAt > 0) {
    const progressAge = Math.max(
      0,
      Math.round((Date.now() - goal.lastProgressAt) / 1000),
    );
    lines.push(`Last progress: ${progressAge}s ago`);
  } else {
    lines.push('Last progress: none yet');
  }

  lines.push(`No-progress turns: ${goal.noProgressTurns}`);

  if (goal.recoveryTurns > 0) {
    lines.push(
      `Recovery turns: ${goal.recoveryTurns}/${goal.maxRecoveryTurns}`,
    );
  }
  if (goal.unchangedResults > 0) {
    lines.push(
      `Unchanged results: ${goal.unchangedResults}/${goal.maxUnchangedResults}`,
    );
  }
  if (goal.blockedTurns > 0) {
    lines.push(
      `Blocked attempts: ${goal.blockedTurns}/${goal.maxBlockedTurns}`,
    );
  }

  if (goal.lastClaim) {
    const c = goal.lastClaim;
    const checkTarget = c.check.target ? ` (${c.check.target})` : '';
    const sentence = currentClaim(goal);
    if (sentence) lines.push(sentence);
    const quality = claimQualityLabel(c.outcome.status);
    lines.push(
      `Last claim: [${quality}] check=${c.check.path}${checkTarget} verdict=${c.check.verdict} detail="${c.outcome.detail}"`,
    );
  }

  if (goal.lastCheckpoint) {
    lines.push(`Recent checkpoint: ${goal.lastCheckpoint.summary}`);
  } else {
    lines.push('Recent checkpoint: none yet');
  }

  if (goal.pendingProposal && !TERMINAL_STATUSES.has(goal.status)) {
    lines.push(
      ...proposalLines(goal.pendingProposal),
      `  Run /${commandName} accept to apply or /${commandName} reject to discard`,
    );
  }

  lines.push(
    `Last status: ${goal.lastStatus || 'No assistant turn recorded yet.'}`,
  );

  const limit = contextLimitGuidance(goal, commandName);
  const waiting = isSelfResolvingStop(goal.status, goal.stopReason);
  const stopped = goal.status !== 'active' && goal.status !== 'finalizing';
  if (waiting) {
    lines.push(
      opts?.queueHint ??
        stopReasonLabel(goal.stopReason, commandName, goal.status),
    );
  } else if (stopped) {
    if (goal.stopReason)
      lines.push(
        `Stopped: ${limit ? goal.stopReason : stopReasonLabel(goal.stopReason, commandName, goal.status)}`,
      );
    if (goal.blockedReason) lines.push(`Blocked reason: ${goal.blockedReason}`);
  }
  if (limit) {
    lines.push(limit);
  } else if (stopped && !waiting) {
    if (goal.status === 'blocked') {
      lines.push(
        `Suggested action: address the blocker, then run /${commandName} resume`,
      );
    } else if (TERMINAL_STATUSES.has(goal.status)) {
      lines.push(terminalGuidance(goal, commandName));
    } else {
      lines.push(
        `Suggested action: run /${commandName} resume to continue, or /${commandName} clear ${goal.goalId} to discard this goal.`,
      );
    }
  }

  return lines.join('\n');
}

function formatUsage(usage: GoalState['usage']): string {
  const parts: string[] = [];
  if (usage.input) parts.push(`input: ${usage.input.toLocaleString()}`);
  if (usage.output) parts.push(`output: ${usage.output.toLocaleString()}`);
  if (usage.reasoning)
    parts.push(`reasoning: ${usage.reasoning.toLocaleString()}`);
  if (usage.cacheRead)
    parts.push(`cacheRead: ${usage.cacheRead.toLocaleString()}`);
  if (usage.cacheWrite)
    parts.push(`cacheWrite: ${usage.cacheWrite.toLocaleString()}`);
  if (usage.costKnown && usage.cost > 0)
    parts.push(`cost: $${usage.cost.toFixed(4)}`);
  return `Usage: ${parts.join(', ') || 'none'}`;
}

export function formatHistory(history: GoalLifecycleEvent[]): string {
  const signals = history.filter(isSignalHistoryEntry);
  if (signals.length === 0) return 'No lifecycle events recorded.';
  const lines: string[] = [];
  for (const entry of signals) {
    lines.push(
      `[${formatRelativeTime(entry.timestamp)}] ${entry.type}: ${entry.detail}`,
    );
  }
  return lines.join('\n');
}

/**
 * The full raw lifecycle trail, including bookkeeping `tracking`/`mutation`
 * entries the signal-filtered {@link formatHistory} hides. Used by
 * `/goal history --verbose` / `--full`.
 */
export function formatHistoryRaw(history: GoalLifecycleEvent[]): string {
  if (history.length === 0) return 'No lifecycle events recorded.';
  const lines: string[] = [];
  for (const entry of history) {
    lines.push(
      `[${formatRelativeTime(entry.timestamp)}] ${entry.type}: ${String(
        entry.detail ?? '',
      )}`,
    );
  }
  return lines.join('\n');
}

/** A queued step starts automatically only when its predecessor can hand off.
 * Use the same eligibility test as startup settlement, including spent budgets. */
export function queuedResumeHint(
  goals: GoalState[],
  commandName: string,
): string | undefined {
  const first = goals.findIndex(goal => !TERMINAL_STATUSES.has(goal.status));
  const next = goals[first];
  if (
    next?.status !== 'paused' ||
    next.stopReason !== 'queued' ||
    awaitsPromotion(goals[first - 1], next)
  )
    return;
  return `No earlier step can start the queue. Run /${commandName} resume ${next.goalId} to start “${next.condition}”.`;
}

export function formatGoalList(
  goals: GoalState[],
  archived: GoalResult[],
  focusedId: string | null,
  commandName = 'goal',
  isOrdered = false,
): string {
  if (goals.length === 0 && archived.length === 0) {
    return `No goals yet. Set one with \`/${commandName} <condition>\`.`;
  }

  const lines: string[] = [];
  if (isOrdered) lines.push('(ordered sequence)');
  const queueHint = isOrdered
    ? queuedResumeHint(goals, commandName)
    : undefined;
  if (goals.length > 0) {
    lines.push(`Goals (${goals.length}):`);
    goals.forEach((goal, index) => {
      const marker =
        goal.goalId === focusedId
          ? 'focused'
          : goal.status !== 'active' || goal.stopReason
            ? 'background'
            : 'idle';
      const state =
        queueHint && goal.stopReason === 'queued'
          ? ''
          : goal.status !== 'active' || goal.stopReason
            ? ` — ${goal.stopReason ? stopReasonLabel(goal.stopReason, commandName, goal.status) : goal.status}`
            : '';
      const tag = isSelfResolvingStop(goal.status, goal.stopReason)
        ? `[${statusTag(goal.status, goal.stopReason)}] `
        : '';
      lines.push(
        `${index + 1}. [${marker}] ${tag}${goal.condition}${state}\n   ID ${goal.goalId}`,
      );
    });
    if (queueHint) lines.push(queueHint);
    lines.push(
      'Markers: focused = selected for commands | idle = active between turns | background = waiting or stopped.',
    );
    lines.push(`Switch with \`/${commandName} focus <number>\`.`);
  } else {
    lines.push('No active goals.');
  }

  if (archived.length > 0) {
    lines.push('', `Archived (${archived.length}, newest last):`);
    for (const result of archived) {
      const isUnattested =
        result.lastClaim?.outcome?.status === 'unverifiable-claim';
      const stateLabel = isUnattested
        ? `${result.state} [unattested]`
        : result.state;
      lines.push(`- [${stateLabel}] ${result.condition}`);
    }
  }

  return lines.join('\n');
}

export function formatGoalResult(result: GoalResult): string {
  const isUnattested =
    result.lastClaim?.outcome?.status === 'unverifiable-claim';
  const stateLabel = isUnattested
    ? `${result.state} [unattested: ${unattestedReason(result.lastClaim)}]`
    : result.state;
  const lines = [`Last goal: ${result.condition}`, `State: ${stateLabel}`];
  if (result.tokenBudget) {
    const used = chargedTokens(result.usage);
    lines.push(
      `Token budget: ${used.toLocaleString()}/${result.tokenBudget.toLocaleString()}`,
    );
  }
  if (result.blockedReason) lines.push(`Blocked: ${result.blockedReason}`);
  return lines.join('\n');
}

/**
 * Header prefix for TUI mode output indicating dashboard availability.
 */
export const TUI_MODE_HEADER = '[TUI mode]';

/**
 * Header prefix for server mode output routed directly to the model as a chat turn.
 */
export const SERVER_MODE_HEADER =
  '[Server mode - output routed to model as chat turn]';
