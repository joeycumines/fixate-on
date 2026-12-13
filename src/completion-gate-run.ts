/**
 * completion-gate-run.ts — runs the verifier for a goal and applies the verdict.
 *
 * Extracted from hooks.ts's `executeDecision`. The gate's policy evaluation lives in
 * completion-gate.ts; this module connects to the verifier and drives state machine transitions.
 *
 * Dependencies: completion-gate.ts, stop-guard.ts, state-machine.ts.
 *
 * Note: Host interfaces are declared structurally to avoid circular dependencies.
 * `removeGoal`'s second parameter is typed as `TransitionSource` rather than `string`
 * because the caller is recorded as the removal provenance in the transition log.
 */
import {
  accountSupersededClaim,
  type CandidateIdentity,
  captureCandidateIdentity,
  type CompletionVerdict,
  evaluateRecovery,
  evaluateVerifierFailure,
  isFreshnessUnknownFingerprint,
  type RecoveryConfig,
  type RecoveryState,
  type VerifierFailure,
} from './completion-gate.ts';
import {scanPrematureExit} from './stop-guard.ts';
import {capBlockedReason} from './persistence.ts';
import {
  sessionEvidence,
  type SessionEvidence,
} from './verification-evidence.ts';
import type {
  ClaimCheck,
  ClaimCheckPath,
  ClaimOutcome,
  GoalState,
  GoalStateMachine,
  GoalStatus,
  TransitionOptions,
  TransitionSource,
} from './state-machine.ts';
import {
  createGoalWorkScope,
  type GoalWorkDeps,
  type GoalWorkSession,
} from './goal-work-scope.ts';

/**
 * Host dependencies required by the completion gate: verifier execution
 * and per-goal recovery bounds.
 */
export interface CompletionGateDeps {
  /** Resolve and consult the judge. Returns a verdict or a failure. */
  runVerifier: (ctx: {
    goal: GoalState;
    sessionID: string;
    cwd: string;
    latestText: string;
    sessionEvidence?: SessionEvidence;
    candidateIdentity: CandidateIdentity;
  }) => Promise<
    | {
        verdict: CompletionVerdict;
        checkPath?: ClaimCheckPath;
        checkTarget?: string;
      }
    | {
        failure: VerifierFailure;
        checkPath?: ClaimCheckPath;
        checkTarget?: string;
      }
  >;
  /** Recovery configuration defining per-goal bounds. */
  recoveryConfig: RecoveryConfig;
  /**
   * Captures the candidate identity for the goal's workspace.
   * Injected alongside `runVerifier` to allow tests to avoid ambient git state.
   */
  captureIdentity?: (cwd: string) => Promise<CandidateIdentity>;
}

/**
 * Structural definition of the session methods required by the gate runner.
 */
export interface GateRunSession extends GoalWorkSession {
  autoPromote?: (predecessor: GoalStateMachine) => Promise<void>;
  beginSettlement?: (receipt: {
    goalId: string;
    sessionID: string;
    targetStatus: string;
    kind: string;
    revision: number;
    startedAt: number;
  }) => Promise<void>;
  completeSettlement?: (goalId: string) => Promise<void>;

  setPendingIntent(goalId: string, intent: null): void;

  isOrdered(): boolean;

  removeGoal(goalId: string, caller?: TransitionSource): Promise<void>;
}

/**
 * Capability interface for sending bounded recovery prompts back to the session.
 * Declared structurally to avoid circular dependency cycles with hooks.ts.
 */
export type SendRecoveryPrompt = (args: {
  sessionID: string;
  machine: GoalStateMachine;
  verdict: CompletionVerdict;
  recovery: {recoveryTurns: number; maxRecoveryTurns: number};
  nextState: RecoveryState;
  phraseReason: string | null;
  claimText?: string;
}) => Promise<void>;

/** Host surface dependencies including gate configuration, logging, and notifications. */
export interface GateRunDeps extends GoalWorkDeps {
  completionGate: CompletionGateDeps;
  logError: (message: string, error?: unknown) => Promise<void>;
  workspaceDirectory?: string;
  announceGoalDecision?: (sessionID: string, text: string) => Promise<void>;
}

export interface GateRunArgs {
  goal: GoalState;
  machine: GoalStateMachine;
  session: GateRunSession;
  sessionID: string;
  deps: GateRunDeps;
  triageReason: string | null;
  preRunAssistantID: string;
  sendRecoveryPrompt: SendRecoveryPrompt;
  recentMessages?: readonly unknown[];
  updateGoal?: SessionEvidence['updateGoal'];
  /** Whether the agent's claim asserts completion (default) or a blocker. */
  claimedStatus?: 'complete' | 'blocked';
}

export async function runCompletionGate(args: GateRunArgs): Promise<void> {
  const {
    goal,
    machine,
    session,
    sessionID,
    deps,
    preRunAssistantID,
    sendRecoveryPrompt,
  } = args;
  const scope = createGoalWorkScope(sessionID, session, machine, deps);
  const gate = deps.completionGate;
  let triageReason = args.triageReason;

  const claimedStatus = args.claimedStatus ?? 'complete';

  const recordClaim = (
    check: Omit<ClaimCheck, 'timestamp'>,
    outcome: Omit<ClaimOutcome, 'timestamp'>,
  ) =>
    scope.recordClaim({
      actor: 'agent',
      claimedStatus,
      claimText:
        goal.lastAssistantText ||
        (claimedStatus === 'blocked'
          ? 'natural-stop blocker claim'
          : 'update_goal { status: complete }'),
      check: {...check, timestamp: Date.now()},
      outcome: {...outcome, timestamp: Date.now()},
    });

  // Every verdict uses the same persistence, archival, and promotion path. Only
  // a successfully committed transition may clear the goal or advance a sequence.
  const finish = async (
    options: {
      archive?: {kind: string; source: TransitionSource};
      announcement?: string;
    } = {},
  ) => {
    if (!scope.canFinish()) return;
    if (options.archive) {
      await session.beginSettlement?.({
        goalId: goal.goalId,
        sessionID,
        targetStatus: 'complete',
        kind: options.archive.kind,
        revision: machine.currentRevision,
        startedAt: Date.now(),
      });
      if (!scope.canFinish()) return;
    }
    session.setPendingIntent(goal.goalId, null);
    if (!(await scope.persist())) return;
    // Keep the terminal predecessor until its successor has inherited the
    // assistant turn boundary. The queue checks eligibility under lock.
    if (
      scope.canFinish() &&
      options.archive &&
      session.autoPromote &&
      session.isOrdered()
    )
      await session.autoPromote(machine);
    if (options.archive) {
      await session.removeGoal(goal.goalId, options.archive.source);
      await session.persist();
      await session.completeSettlement?.(goal.goalId);
    }
    if (options.announcement && (options.archive || scope.current()))
      await deps.announceGoalDecision?.(sessionID, options.announcement);
  };

  // Capture ownership before the first asynchronous operation, including the
  // workspace identity read. Ordinary messages invalidate it without a pause.
  const cwd =
    goal.executionContext?.cwd ?? deps.workspaceDirectory ?? process.cwd();
  const captureIdentity = gate.captureIdentity ?? captureCandidateIdentity;
  let candidateIdentity: CandidateIdentity;
  try {
    candidateIdentity = await captureIdentity(cwd);
  } catch {
    candidateIdentity = {
      candidate: 'no-head',
      fingerprint: 'unknown',
      freshnessUnknown: true,
    };
  }
  if (!scope.current()) return;

  let verifierResult: Awaited<ReturnType<CompletionGateDeps['runVerifier']>>;
  try {
    verifierResult = await gate.runVerifier({
      goal: machine.snapshot(),
      sessionID,
      cwd,
      latestText: goal.lastAssistantText || '',
      sessionEvidence: {
        ...sessionEvidence(goal, cwd, args.recentMessages ?? []),
        ...(args.updateGoal && {updateGoal: args.updateGoal}),
      },
      candidateIdentity,
    });
  } catch (err) {
    verifierResult = {
      failure: {
        kind: 'judge-error',
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }
  // A stale operation must not clear a newer turn's pending intent either.
  if (!scope.current()) return;

  const postRunGoal = machine.snapshot();
  if (postRunGoal.status !== 'active') return;
  if (postRunGoal.lastAssistantMessageID !== preRunAssistantID) {
    // New assistant observations may be bookkeeping without a revision change.
    // Retain the existing bound on repeatedly superseded completion assertions.
    const superseded = accountSupersededClaim(
      postRunGoal,
      candidateIdentity,
      fp => !isFreshnessUnknownFingerprint(fp),
    );
    if (
      !(await scope.mutate(
        g => {
          g.attestationRetryAt = 0;
          g.lastCandidate = candidateIdentity.candidate;
          g.lastFingerprint = candidateIdentity.fingerprint;
          g.unchangedResults = superseded.unchangedResults;
          g.recoveryTurns = superseded.recoveryTurns;
        },
        {
          source: 'update_goal',
          detail: 'Tracked superseded completion assertion',
          skipPersist: true,
        },
      ))
    )
      return;
    if (
      superseded.stoppedBecause &&
      !(await scope.transition('paused', {
        source: 'update_goal',
        stopReason:
          superseded.stoppedBecause === 'unchanged'
            ? 'unattested completion asserted repeatedly'
            : 'recovery exhausted',
        detail: superseded.detail,
      }))
    )
      return;
    await finish();
    return;
  }
  if (postRunGoal.lastAssistantText) {
    const retriage =
      postRunGoal.languageTriage !== false
        ? scanPrematureExit(postRunGoal.lastAssistantText)
        : {tier: 'none' as const, reason: ''};
    triageReason = retriage.tier === 'phrase' ? retriage.reason : null;
  }

  // The host, rather than the verifier model, supplies the workspace identity.
  if ('verdict' in verifierResult) {
    verifierResult = {
      ...verifierResult,
      verdict: {
        ...verifierResult.verdict,
        candidate: candidateIdentity.candidate,
        fingerprint: candidateIdentity.fingerprint,
      },
    };
  }
  const prior: RecoveryState = {
    taskID: postRunGoal.goalId,
    recoveryTurns: postRunGoal.recoveryTurns,
    unchangedResults: postRunGoal.unchangedResults,
    lastCandidate: postRunGoal.lastCandidate,
    lastFingerprint: postRunGoal.lastFingerprint,
  };
  const perGoalConfig: RecoveryConfig = {
    maxRecoveryTurns: postRunGoal.maxRecoveryTurns,
    maxUnchangedResults: postRunGoal.maxUnchangedResults,
  };
  const attestationObtained =
    'verdict' in verifierResult ||
    verifierResult.failure.kind === 'identity-mismatch';
  if (
    attestationObtained &&
    ((postRunGoal.attestationFaults ?? 0) !== 0 ||
      (postRunGoal.attestationRetryAt ?? 0) !== 0)
  ) {
    if (
      !(await scope.mutate(
        g => {
          g.attestationFaults = 0;
          g.attestationRetryAt = 0;
        },
        {
          source: 'update_goal',
          detail: 'Attestation obtained; consecutive fault run reset',
          skipPersist: true,
        },
      ))
    )
      return;
  }
  const evaluation =
    'verdict' in verifierResult
      ? evaluateRecovery(verifierResult.verdict, prior, perGoalConfig)
      : evaluateVerifierFailure(
          prior,
          perGoalConfig,
          verifierResult.failure,
          postRunGoal.goalId,
          postRunGoal.attestationFaults ?? 0,
        );
  const result = evaluation.result;

  if (result.kind === 'retry-fault') {
    const unchangedOnFault =
      !isFreshnessUnknownFingerprint(postRunGoal.lastFingerprint) &&
      !isFreshnessUnknownFingerprint(candidateIdentity.fingerprint) &&
      postRunGoal.lastCandidate === candidateIdentity.candidate &&
      postRunGoal.lastFingerprint === candidateIdentity.fingerprint
        ? postRunGoal.unchangedResults + 1
        : 0;
    if (unchangedOnFault > postRunGoal.maxUnchangedResults) {
      if (
        !(await scope.transition('paused', {
          source: 'update_goal',
          stopReason: 'unattested completion asserted repeatedly',
          recoveryPause: {
            unchangedResults: unchangedOnFault,
            lastStatus: `Paused after ${unchangedOnFault} unchanged results without an attestation.`,
          },
          detail:
            `The agent asserted completion ${unchangedOnFault} times with no change to the workspace ` +
            'and no attestation obtainable. Paused rather than looping; resume once the work changes.',
        }))
      )
        return;
      await finish({
        announcement: `Paused: the goal asserted completion ${unchangedOnFault} times with no change and no way to check it.`,
      });
      return;
    }
    if (
      !(await recordClaim(
        {path: 'none', verdict: 'NONE', evidence: []},
        {
          status: 'unverifiable-claim',
          detail: `${result.reason} (attempt ${result.attempt}/${result.maxAttempts})`,
        },
      ))
    )
      return;
    if (
      !(await scope.mutate(
        g => {
          g.attestationFaults = (postRunGoal.attestationFaults ?? 0) + 1;
          g.attestationRetryAt = Date.now() + result.backoffMs;
          g.lastCandidate = candidateIdentity.candidate;
          g.lastFingerprint = candidateIdentity.fingerprint;
          g.unchangedResults = unchangedOnFault;
          g.lastTriagedAssistantMessageID = '';
          g.stopReason = 'completion verification unavailable';
          g.lastStatus =
            `Attestation could not be obtained: ${result.reason}. ` +
            `Retrying (attempt ${result.attempt}/${result.maxAttempts}).`;
        },
        {
          source: 'update_goal',
          detail: `Attestation fault ${result.attempt}/${result.maxAttempts}`,
          skipPersist: true,
        },
      ))
    )
      return;
    await finish({
      announcement:
        `Attestation could not be obtained (${result.reason}). ` +
        `The goal is unchanged and will be retried; attempt ${result.attempt} of ${result.maxAttempts}.`,
    });
    return;
  }
  if (result.kind === 'abstain') {
    if (
      !(await scope.mutate(
        g => {
          g.attestationRetryAt = 0;
          g.lastStatus = `Completion verification unavailable: ${result.reason}`;
        },
        {
          source: 'update_goal',
          detail: 'Completion gate abstained',
          skipPersist: true,
        },
      ))
    )
      return;
    await finish();
    return;
  }

  const check: Omit<ClaimCheck, 'timestamp'> = {
    path: verifierResult.checkPath ?? 'judge',
    target: verifierResult.checkTarget,
    verdict:
      'verdict' in verifierResult
        ? verifierResult.verdict.state
        : 'VERIFIER_FAILURE',
    evidence:
      'verdict' in verifierResult ? verifierResult.verdict.evidence : undefined,
  };
  let outcome: Omit<ClaimOutcome, 'timestamp'>;
  let target: GoalStatus = 'paused';
  let transition: TransitionOptions;
  let announcement: string | undefined;

  // Describe the verdict once, then apply every claim and transition through the
  // same guarded scope. No branch may proceed after losing its human-turn boundary.
  switch (result.kind) {
    case 'settle-complete':
      outcome = {
        status: 'verified-complete',
        detail: `Attested by the verifier (candidate ${result.verdict.candidate})`,
      };
      target = 'complete';
      transition = {
        source: 'update_goal',
        stopReason: 'completed (verifier: COMPLETE)',
        detail: `Goal marked complete via update_goal (verifier verdict: COMPLETE, candidate ${result.verdict.candidate})`,
      };
      break;
    case 'settle-unattestable':
      check.path = 'none';
      check.target = undefined;
      check.verdict = 'NONE';
      check.evidence = [];
      outcome = {status: 'unverifiable-claim', detail: result.reason};
      if (claimedStatus === 'blocked') {
        target = 'paused';
        transition = {
          source: 'update_goal',
          stopReason:
            'paused (no attestation could be obtained for blocker claim)',
          detail:
            'The agent claimed a blocker and no attestation could be obtained after ' +
            `${result.attempts} attempts (${result.reason}). Paused for review rather than looping or marking complete.`,
        };
        announcement =
          `Goal paused without an attestation: ${result.reason}. ` +
          'The blocker claim could not be independently checked.';
      } else {
        target = 'complete';
        transition = {
          source: 'update_goal',
          stopReason: 'completed (no attestation could be obtained)',
          detail:
            'The agent claimed completion and no attestation could be obtained after ' +
            `${result.attempts} attempts (${result.reason}). Settled with this receipt rather than looping.`,
        };
        announcement =
          `Goal settled without an attestation: ${result.reason}. ` +
          'The completion is recorded as unattested — no verifier could confirm it.';
      }
      break;
    case 'settle-blocked': {
      const blockedReason = capBlockedReason(
        result.verdict.outstanding.join('; '),
      );
      outcome = {status: 'blocked-acknowledged', detail: blockedReason};
      target = 'blocked';
      transition = {
        source: 'update_goal',
        stopReason: 'blocked (verifier: BLOCKED)',
        blockedReason,
        detail: `Verifier reported BLOCKED: ${blockedReason}`,
      };
      break;
    }
    case 'settle-needs-input': {
      const reason = result.verdict.outstanding.join('; ');
      outcome = {status: 'claim-refuted', detail: reason};
      transition = {
        source: 'update_goal',
        stopReason: `needs input (verifier: NEEDS_INPUT): ${reason}`,
        detail: `Verifier reported NEEDS_INPUT: ${reason}`,
      };
      break;
    }
    case 'settle-cancelled':
      outcome = {
        status: 'claim-refuted',
        detail: 'Verifier relayed authorized CANCELLED; work state preserved',
      };
      transition = {
        source: 'update_goal',
        stopReason: `cancelled (verifier: CANCELLED): ${result.verdict.outstanding.join('; ')}`,
        detail: 'Verifier relayed authorized CANCELLED; goal remains resumable',
      };
      break;
    case 'escalate':
      outcome = {status: 'claim-refuted', detail: result.reason};
      transition = {
        source: 'update_goal',
        stopReason: 'recovery exhausted (escalated)',
        recoveryPause: {
          unchangedResults: evaluation.next.unchangedResults,
          lastStatus: `Escalated: ${result.reason}`,
        },
        detail: result.reason,
      };
      announcement = `Goal paused. ${result.reason}`;
      break;
    case 'recover':
      if (
        !(await recordClaim(
          {
            ...check,
            verdict: 'WORKING',
            evidence: result.verdict.evidence,
          },
          {
            status: 'claim-refuted',
            detail:
              result.verdict.outstanding.join('; ') ||
              'Claim refuted by verifier',
          },
        ))
      )
        return;
      if (!scope.current()) return;
      await sendRecoveryPrompt({
        sessionID,
        machine,
        verdict: result.verdict,
        recovery: {
          recoveryTurns: result.recoveryN,
          maxRecoveryTurns: result.maxRecovery,
        },
        nextState: evaluation.next,
        phraseReason: triageReason,
        claimText: goal.lastAssistantText || undefined,
      });
      return;
  }
  if (!(await recordClaim(check, outcome))) return;
  if (result.kind === 'settle-unattestable') {
    if (
      !(await scope.mutate(
        g => {
          g.attestationRetryAt = 0;
        },
        {
          source: 'update_goal',
          detail: 'Fault bound reached',
          skipPersist: true,
        },
      ))
    )
      return;
  }
  if (!(await scope.transition(target, transition))) return;
  await finish({
    archive:
      target === 'complete'
        ? {
            kind: result.kind,
            source:
              result.kind === 'settle-unattestable'
                ? 'update_goal'
                : 'completion-gate',
          }
        : undefined,
    announcement,
  });
}
