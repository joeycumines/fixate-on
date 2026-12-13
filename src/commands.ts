import type {ActivationStops} from './activation-stops.ts';
import {GoalCreation} from './goal-creation.ts';
import {applyObjectiveEdit} from './state-machine.ts';
import type {
  FocusResult,
  GoalProgressNote,
  GoalState,
  GoalStateMachine,
} from './state-machine.ts';
import {
  exceedsGoalTermLimit,
  MAX_COMMAND_ARGUMENT_LENGTH,
  MAX_LIVE_GOALS,
  MAX_GOAL_OBJECTIVE_LENGTH,
  TERMINAL_STATUSES,
} from './goal-types.ts';
import {
  pausedAfterActivation,
  preparingKickoff,
  type KickoffPreparation,
} from './kickoff-preparation.ts';
import type {GoalResult} from './persistence.ts';
import {
  contextLimitGuidance,
  formatGoalList,
  formatGoalResult,
  formatHistory,
  formatHistoryRaw,
  formatStatus,
  queuedResumeHint,
  terminalGuidance,
} from './commands-format.ts';
import {
  parseGoalCommand,
  ATTACHMENT_ACTIVATION_ERROR,
  NO_ARG_SUBCOMMANDS,
  parseGoalArguments,
  resolveGoalRef,
  resolveOperandMachine,
  splitLeadingGoalId,
  splitObjectives,
  stripWrappingQuotes,
} from './commands-args.ts';
import type {CreateGoalOptions} from './tools.ts';
import {buildHandbackDeliverable} from './handback.ts';
import {
  SELF_RESOLVING_STOP_REASONS,
  statusTag,
  stopReasonLabel,
} from './status-label.ts';

const MAX_CHECKPOINTS = 20;

export interface CommandSessionContext {
  sessionID: string;
  /**
   * Workspace the goal's work happens in. Handback and review must diff THIS
   * directory, not `process.cwd`: the host's session directory is the
   * authority for what the goal touched, and reading the process cwd made the
   * diff — and its runtime — depend on wherever the plugin was launched from.
   */
  workspaceDirectory?: string;
  getMachine: () => GoalStateMachine | null;
  /**
   * Resolve a specific goal's machine (FOCUS-CONTRACT-1 clause 4). Every
   * action that names a goal needs this: resolving through `getMachine`
   * targets whatever is FOCUSED, which is how a card action aimed at one goal
   * landed on another. Optional so existing fixtures keep compiling.
   */
  getMachineById?: (goalId: string) => GoalStateMachine | null;
  listActiveGoals: () => GoalState[];
  listArchivedResults: () => GoalResult[];
  prepareGoalUsage?: (budgeted: boolean) => Promise<void>;
  createGoal: (
    objective: string,
    options: CreateGoalOptions,
  ) => GoalStateMachine;
  replaceGoals: (
    objective: string,
    options: CreateGoalOptions,
  ) => Promise<GoalStateMachine>;
  removeGoal: (
    goalId: string,
    caller?: import('./state-machine.ts').TransitionSource,
  ) => Promise<void>;
  clearSession: () => Promise<void> | void;
  focusGoal: (goalId: string) => Promise<FocusResult>;
  addOrderedSession: () => void;
  isOrdered: () => boolean;
  persist: () => Promise<boolean>;
  /**
   * Whether another live process holds this session's file. `persist`
   * returning false has several causes; only a lease refusal is somebody
   * else's process, so the `NOT SAVED` line asks rather than assumes.
   */
  isOwnedElsewhere?: () => boolean;
  hasRetainedKickoff?: (goalId: string) => boolean;
  kickoffAdmissionInFlight?: (goalId: string) => boolean;
}

export interface CommandOutcome {
  ok: boolean;
  text: string;
  /**
   * The goal the command actually targeted, when deterministic (e.g. `add`
   * returns the newly created goal). Lets dispatchers pair kickoff
   * attachments with the correct goal under concurrent commands.
   */
  targetGoalId?: string;
  /** The target run captured before persistence; never adopt a later run. */
  targetRunId?: string;
  /** The semantic revision accepted by this command, before persistence awaits. */
  targetRevision?: number;
  /** Whether this command activated work, when known before dispatch. */
  enteredActive?: boolean;
}

const passOutcome = (
  text: string,
  targetGoalId?: string,
  targetRevision?: number,
  targetRunId?: string,
): CommandOutcome => ({
  ok: true,
  text,
  ...(targetGoalId ? {targetGoalId} : {}),
  ...(targetRevision !== undefined ? {targetRevision} : {}),
  ...(targetRunId ? {targetRunId} : {}),
});
const failOutcome = (text: string): CommandOutcome => ({ok: false, text});

function checkpointWarning(session: CommandSessionContext): string {
  return session.isOwnedElsewhere?.()
    ? 'Snapshot NOT SAVED — this host could not acquire the session file. Check for another running process.'
    : 'Snapshot NOT SAVED — the change is live in memory. Ledger entries may restore it on restart. Check goal status before retrying.';
}

export async function handleCommand(
  args: string,
  session: CommandSessionContext,
  commandName = 'goal',
): Promise<string> {
  const outcome = await handleCommandOutcome(args, session, commandName);
  return outcome.text;
}

export async function handleCommandOutcome(
  args: string,
  session: CommandSessionContext,
  commandName = 'goal',
  options: {
    hasAttachments?: boolean;
    activationStops?: ActivationStops;
    kickoffPreparation?: KickoffPreparation;
    userCommandStartedAt?: number;
  } = {},
): Promise<CommandOutcome> {
  const userCommandStartedAt = options.userCommandStartedAt ?? Date.now();
  if (args.length > MAX_COMMAND_ARGUMENT_LENGTH) {
    return failOutcome(
      `Goal command arguments must be ${MAX_COMMAND_ARGUMENT_LENGTH} characters or fewer.`,
    );
  }

  const trimmed = args.trim();
  const command = parseGoalCommand(trimmed);
  // These reporting commands take no operand and are dispatched before the
  // general no-argument guard below, so reject trailing text here.
  if (
    (command.action === 'handback' || command.action === 'review') &&
    typeof command.operand === 'string' &&
    command.operand.trim().length > 0
  ) {
    return failOutcome(
      `\`/${commandName} ${command.root}\` does not accept additional arguments. Run \`/${commandName} ${command.root}\` without extra text.`,
    );
  }
  if (
    options.hasAttachments &&
    !['set', 'add', 'sequence', 'resume', 'edit'].includes(command.action)
  )
    return failOutcome(ATTACHMENT_ACTIVATION_ERROR);
  const queueHint = () =>
    session.isOrdered()
      ? queuedResumeHint(session.listActiveGoals(), commandName)
      : undefined;
  const verbose = command.verbose;
  if (command.action === 'status') {
    const machine = session.getMachine();
    if (machine) {
      return passOutcome(
        formatStatus(machine.snapshot(), commandName, {
          verbose,
          queueHint:
            machine.state.stopReason === 'queued' ? queueHint() : undefined,
        }),
      );
    }
    const archived = session.listArchivedResults();
    if (archived.length > 0) {
      return passOutcome(formatGoalResult(archived[archived.length - 1]));
    }
    return passOutcome(
      `No active goal. Set one with \`/${commandName} <condition>\`.`,
    );
  }

  // `history [--verbose|--full]`: bare shows signal lifecycle entries; the flag
  // adds the raw trail (including bookkeeping mutations the bare view filters).
  if (command.action === 'history') {
    const historyVerbose = command.verbose;
    const machine = session.getMachine();
    if (machine) {
      const goal = machine.snapshot();
      return passOutcome(
        [
          `Goal history for: ${goal.condition}`,
          '',
          `Latest checkpoint: ${goal.lastCheckpoint?.summary || 'none yet'}`,
          '',
          historyVerbose
            ? formatHistoryRaw(goal.history)
            : formatHistory(goal.history),
        ].join('\n'),
      );
    }
    const archived = session.listArchivedResults();
    if (archived.length > 0) {
      const last = archived[archived.length - 1];
      return passOutcome(
        [
          `Last goal history for: ${last.condition}`,
          '',
          `Latest checkpoint: ${last.lastCheckpoint?.summary || 'none recorded'}`,
          '',
          historyVerbose
            ? formatHistoryRaw(last.history)
            : formatHistory(last.history),
        ].join('\n'),
      );
    }
    return passOutcome(
      `No goal history recorded yet. Set a goal with \`/${commandName} <condition>\`.`,
    );
  }

  // `list` (and `list all` / `ls all`, the documented explicit form of the same
  // listing: live goals plus the settled archive) share one body. Anything
  // else after `list` is rejected rather than treated as an objective.
  if (command.action === 'list') {
    const goals = session.listActiveGoals();
    const archived = session.listArchivedResults();
    const focusedMachine = session.getMachine();
    const focusedId = focusedMachine?.snapshot().goalId ?? null;
    return passOutcome(
      formatGoalList(
        goals,
        archived,
        focusedId,
        commandName,
        session.isOrdered(),
      ),
    );
  }

  if (command.action === 'handback') {
    const machine = session.getMachine();
    if (!machine) {
      return failOutcome(
        `No active goal. Set one with \`/${commandName} <condition>\`.`,
      );
    }
    const goal = machine.snapshot();
    const deliverable = await buildHandbackDeliverable(
      goal,
      session.workspaceDirectory,
    );
    return passOutcome(
      [
        `# Handback Deliverable for Goal [${deliverable.goalId}]`,
        `Objective: ${deliverable.condition}`,
        `Status: ${deliverable.status}`,
        `Claims: ${deliverable.claims.length} recorded`,
        '',
        deliverable.externalReviewPayload,
      ].join('\n'),
    );
  }

  if (command.action === 'review') {
    const machine = session.getMachine();
    if (!machine) {
      return failOutcome(
        `No active goal. Set one with \`/${commandName} <condition>\`.`,
      );
    }
    const goal = machine.snapshot();
    const deliverable = await buildHandbackDeliverable(
      goal,
      session.workspaceDirectory,
    );
    return passOutcome(deliverable.externalReviewPayload);
  }

  // Bare clear is refused when the user must choose among multiple goals.
  // Match verb case-insensitively while preserving the goal reference case verbatim.
  if (command.action === 'clear') {
    const requestedRef = command.operand;
    if (requestedRef) {
      const goals = session.listActiveGoals();
      const exact = goals.find(g => g.goalId === requestedRef);
      const matches = exact
        ? [exact]
        : goals.filter(g => g.goalId.startsWith(requestedRef));
      if (matches.length > 1)
        return failOutcome(
          `"${requestedRef}" matches ${matches.length} goals; use more of the id to clear one.`,
        );
      const target = matches[0];
      if (!target) {
        return failOutcome(
          `No active goal matching "${requestedRef}" to clear.`,
        );
      }
      await session.removeGoal(target.goalId);
      await session.persist();
      return passOutcome(
        [`Goal cleared: ${target.condition}`, queueHint()]
          .filter(Boolean)
          .join('\n'),
        target.goalId,
        target.revision,
        target.runId,
      );
    }
    const activeGoals = session.listActiveGoals();
    if (activeGoals.length === 0) {
      return passOutcome('No active goal to clear.');
    }
    if (activeGoals.length > 1) {
      return failOutcome(
        `This session holds ${activeGoals.length} goals; bare \`/${commandName} clear\` would discard all of them. Name one: \`/${commandName} clear <goalId>\`, or \`/${commandName} list\` to see them.`,
      );
    }
    for (const g of activeGoals) {
      await session.removeGoal(g.goalId);
    }
    await session.clearSession();
    await session.persist();
    return passOutcome('Goal cleared.');
  }

  // Bare form targets the focused goal; `pause <ref>` targets an explicit goal.
  if (command.action === 'pause') {
    const ref = command.operand;
    let machine = session.getMachine();
    if (ref) {
      const resolved = resolveGoalRef(session.listActiveGoals(), ref);
      if (!resolved.ok) {
        return failOutcome(
          resolved.reason === 'ambiguous'
            ? `"${ref}" matches ${resolved.matches} goals; use more of the id or the list number.`
            : `No goal found matching "${ref}". Run \`/${commandName} list\` to see available goals.`,
        );
      }
      machine = session.getMachineById?.(resolved.goal.goalId) ?? null;
      if (!machine) {
        return failOutcome(
          `Goal "${resolved.goal.goalId.substring(0, 8)}" is not addressable. Run \`/${commandName} list\`.`,
        );
      }
    }
    if (!machine) {
      return passOutcome(
        `No active goal. Set one with \`/${commandName} <condition>\`.`,
      );
    }
    const pause = await machine.pause({
      source: 'slash-command',
      stopReason: 'paused',
      detail: ref
        ? 'User paused this goal from its card.'
        : 'User paused the active goal.',
      restate: {
        stopReasons: SELF_RESOLVING_STOP_REASONS,
        stopReason: 'explicit pause',
        detail: 'User paused the automatically waiting goal.',
      },
    });
    if (!pause.ok) return failOutcome(pause.error ?? 'Failed to pause goal.');
    const goal = pause.snapshot;
    if (TERMINAL_STATUSES.has(goal.status)) {
      return failOutcome(
        `Goal is ${goal.status} (terminal) and cannot be paused. ${terminalGuidance(goal, commandName)}`,
      );
    }
    if (pause.changed) await session.persist();
    return passOutcome(
      pause.changed
        ? `Goal paused: ${goal.condition}`
        : `Goal is already paused (${stopReasonLabel(goal.stopReason, commandName, goal.status) || goal.status}).`,
      goal.goalId,
      goal.revision,
      goal.runId,
    );
  }

  // Resume follows the same explicit-identifier contract as pause.
  if (command.action === 'resume') {
    const ref = command.operand;
    let machine = session.getMachine();
    if (ref) {
      const resolved = resolveGoalRef(session.listActiveGoals(), ref);
      if (!resolved.ok) {
        return failOutcome(
          resolved.reason === 'ambiguous'
            ? `"${ref}" matches ${resolved.matches} goals; use more of the id or the list number.`
            : `No goal found matching "${ref}". Run \`/${commandName} list\` to see available goals.`,
        );
      }
      machine = session.getMachineById?.(resolved.goal.goalId) ?? null;
      if (!machine) {
        return failOutcome(
          `Goal "${resolved.goal.goalId.substring(0, 8)}" is not addressable. Run \`/${commandName} list\`.`,
        );
      }
    }
    if (!machine) {
      return failOutcome(
        `No active goal. Set one with \`/${commandName} <condition>\`.`,
      );
    }
    const target = machine;
    const result = await target.resume({
      activationAt: userCommandStartedAt,
      source: 'slash-command',
      detail: 'User resumed the goal.',
      restart: {kickoffAdmissionPending: options.hasAttachments},
      validate: goal => {
        if (TERMINAL_STATUSES.has(goal.status))
          return `Goal is ${goal.status} (terminal) and cannot be resumed. ${terminalGuidance(goal, commandName)}`;
        const retained = session.hasRetainedKickoff?.(goal.goalId);
        // A plain resume may retry an existing dispatch while an edit is
        // preparing additional files. The edit remains its successor.
        if (
          ((options.hasAttachments || !retained) && preparingKickoff(target)) ||
          (options.hasAttachments &&
            session.kickoffAdmissionInFlight?.(goal.goalId))
        ) {
          return 'The previous kickoff admission is still in flight. Wait for it to finish before resuming.';
        }
        if (
          (goal.kickoffAdmissionPending ||
            goal.stopReason === 'kickoff admission failed') &&
          !options.hasAttachments &&
          !retained
        ) {
          return `The original kickoff inputs are no longer available. Resubmit \`/${commandName} resume ${goal.goalId}\` with the original attachments, or explicitly edit the objective to start a new kickoff.`;
        }
        if (
          goal.status === 'active' &&
          options.hasAttachments &&
          !goal.kickoffAdmissionPending &&
          !retained
        )
          return ATTACHMENT_ACTIVATION_ERROR;
        if (
          options.kickoffPreparation &&
          !options.kickoffPreparation.claim(target)
        )
          return 'The previous kickoff admission is still in flight.';
        return;
      },
      onAlreadyActive: () => options.activationStops?.supersedeEarlier(target),
    });
    if (!result.ok)
      return failOutcome(result.error ?? 'Failed to resume goal.');
    const goal = result.snapshot;
    if (result.changed) await session.persist();
    const message = result.changed
      ? `Goal resumed: ${goal.condition} (turn count restarted at 0, token usage preserved.)`
      : 'Goal is already running.';
    return {
      ...passOutcome(
        [message, contextLimitGuidance(goal, commandName)]
          .filter(Boolean)
          .join('\n'),
        goal.goalId,
        goal.revision,
        goal.runId,
      ),
      enteredActive: result.changed,
    };
  }

  if (command.action === 'accept' || command.action === 'reject') {
    const machine = session.getMachine();
    if (!machine) {
      return failOutcome(
        `No active goal. Set one with \`/${commandName} <condition>\`.`,
      );
    }
    const goal = machine.snapshot();
    if (TERMINAL_STATUSES.has(goal.status))
      return failOutcome(
        `Goal is ${goal.status} (terminal). ${terminalGuidance(goal, commandName)}`,
      );
    const proposal = goal.pendingProposal;
    if (!proposal)
      return failOutcome(`No pending proposal to ${command.action}.`);
    const rawArg = command.operand;
    if (rawArg && rawArg !== proposal.proposalId)
      return failOutcome(
        `Proposal ID mismatch: pending proposal is "${proposal.proposalId}", but "${rawArg}" was requested.`,
      );

    const accept = command.action === 'accept';
    if (accept && exceedsGoalTermLimit(proposal))
      return failOutcome(
        `Each proposed term, artifact pointer and reason must be ${MAX_GOAL_OBJECTIVE_LENGTH} characters or fewer.`,
      );
    const label = `proposal [${proposal.proposalId}]`;
    const decision = `${accept ? 'Accepted' : 'Rejected'} ${label}`;
    const applied = await machine.mutate(
      g => {
        if (accept) {
          if (proposal.objective) g.condition = proposal.objective;
          if (proposal.successCriteria !== undefined)
            g.successCriteria = proposal.successCriteria;
          if (proposal.constraints !== undefined)
            g.constraints = proposal.constraints;
          if (proposal.artifactPointers !== undefined)
            g.artifactPointers = proposal.artifactPointers;
          g.objectiveUpdatedPending = true;
        }
        g.pendingProposal = null;
        g.lastStatus = `${decision}: ${proposal.reason}`;
      },
      {
        source: 'slash-command',
        publishAfterAppend: true,
        detail: `Human ${accept ? 'accepted' : 'rejected'} ${label}: ${proposal.reason}`,
        guard: current =>
          !TERMINAL_STATUSES.has(current.status) &&
          session.getMachine() === machine &&
          current.runId === goal.runId &&
          current.revision === goal.revision &&
          current.pendingProposal?.proposalId === proposal.proposalId,
      },
    );
    if (!applied.ok)
      return failOutcome(
        `Could not ${command.action} ${label}. The goal or proposal changed. Run /${commandName} status to review it.`,
      );
    const saved = await session.persist();
    const message = accept
      ? `${decision}: terms updated.\nReason: ${proposal.reason}`
      : `${decision}.`;
    return passOutcome(
      saved
        ? message
        : `${message}\nNOT SAVED — the host could not save the updated snapshot.`,
      goal.goalId,
      applied.revision,
      goal.runId,
    );
  }

  // Edit objective: accepts either `edit <objective>` (focused goal) or
  // `edit <goalId> <objective>` (explicit goal).
  if (command.action === 'edit') {
    const {goalId: namedGoalId, rest: editOperand} = splitLeadingGoalId(
      session.listActiveGoals(),
      command.operand,
    );
    const resolvedEdit = resolveOperandMachine(session, namedGoalId);
    if (resolvedEdit.error) return failOutcome(resolvedEdit.error);
    const machine = resolvedEdit.machine;
    if (!machine) {
      return failOutcome(
        `No active goal to edit. Set one with \`/${commandName} <condition>\`.`,
      );
    }
    const newObjective = stripWrappingQuotes(editOperand);
    if (!newObjective.trim()) {
      return failOutcome(
        `No new objective provided. Use \`/${commandName} edit <new objective>\`.`,
      );
    }
    if (newObjective.length > MAX_GOAL_OBJECTIVE_LENGTH) {
      return failOutcome(
        `Goal objective must be ${MAX_GOAL_OBJECTIVE_LENGTH} characters or fewer.`,
      );
    }
    const editGoal = machine.pendingActivation?.snapshot ?? machine.snapshot();
    const canEdit = () =>
      !preparingKickoff(machine, options.kickoffPreparation) &&
      !session.kickoffAdmissionInFlight?.(editGoal.goalId);
    const claimEdit = () =>
      canEdit() && (options.kickoffPreparation?.claim(machine) ?? true);
    if (!canEdit()) {
      return failOutcome(
        'The previous kickoff admission is still in flight. Wait for it to finish before editing this goal.',
      );
    }
    if (
      options.hasAttachments &&
      editGoal.status === 'active' &&
      !(
        editGoal.kickoffAdmissionPending &&
        !session.hasRetainedKickoff?.(editGoal.goalId)
      )
    )
      return failOutcome(ATTACHMENT_ACTIVATION_ERROR);
    if (TERMINAL_STATUSES.has(editGoal.status)) {
      return failOutcome(
        `Goal is ${editGoal.status} (terminal) and cannot be edited. ${terminalGuidance(editGoal, commandName)}`,
      );
    }
    // Publish the new terms and their input requirement in one commit.
    // A stop queued during persistence must see the complete edit.
    const edit = {
      condition: newObjective,
      // An explicit edit can waive lost inputs, but never live retained ones.
      kickoffAdmissionPending: !!(
        options.hasAttachments ||
        (editGoal.kickoffAdmissionPending &&
          session.hasRetainedKickoff?.(editGoal.goalId))
      ),
    };
    const guard = (goal: Readonly<GoalState>) =>
      goal.revision === editGoal.revision &&
      session
        .listActiveGoals()
        .some(current => current.goalId === goal.goalId) &&
      claimEdit();
    const change = {
      source: 'slash-command' as const,
      detail: 'User edited the goal objective',
      activationAt: userCommandStartedAt,
      guard,
    };
    const edited =
      editGoal.status === 'active'
        ? await machine.mutate(goal => {
            applyObjectiveEdit(goal, edit);
            goal.noProgressTurns = 0;
            goal.noToolCallTurns = 0;
            goal.lastCountedProgressMessageID = '';
            goal.stalledTurnCounted = false;
            goal.lastNoToolCallMessageID = '';
          }, change)
        : await machine.transition('active', {...change, edit});
    if (!edited.ok) return failOutcome(`Failed to edit goal: ${edited.error}`);
    // A following edit may already be writing. Only a committed successor
    // can take this command's place.
    if (machine.pendingActivation) await machine.pendingActivation.settled;
    if (
      machine.state.revision !== edited.revision &&
      !pausedAfterActivation(machine.state, edited.revision)
    )
      return failOutcome(
        'Goal changed while the edit was being saved. The older kickoff was cancelled.',
      );
    const priorStatus = editGoal.status;
    const reactivated = priorStatus !== 'active';
    const limit = contextLimitGuidance(editGoal, commandName);
    await session.persist();
    return passOutcome(
      [
        `Goal objective updated: ${newObjective}`,
        ...(reactivated
          ? [`The goal was ${priorStatus} and is now active again.`]
          : []),
        '',
        `Budgets and history are preserved. Run \`/${commandName} status\` to review.`,
        ...(limit ? [limit] : []),
      ].join('\n'),
      editGoal.goalId,
      edited.revision,
      editGoal.runId,
    );
  }

  if (command.action === 'focus') {
    const ref = command.operand;
    const goals = session.listActiveGoals();
    if (goals.length === 0) {
      return failOutcome(
        `No goals to focus. Set one with \`/${commandName} <condition>\`.`,
      );
    }
    if (!ref) {
      return failOutcome(
        `Specify which goal to focus:\n\n${formatGoalList(goals, [], session.getMachine()?.snapshot().goalId ?? null, commandName)}`,
      );
    }

    const resolved = resolveGoalRef(goals, ref);
    if (!resolved.ok) {
      return failOutcome(
        resolved.reason === 'ambiguous'
          ? `"${ref}" matches ${resolved.matches} goals; use more of the id or the list number.`
          : `No goal found matching "${ref}". Run \`/${commandName} list\` to see available goals.`,
      );
    }

    const focused = await session.focusGoal(resolved.goal.goalId);
    if (!focused.ok) {
      // Distinguish terminal goals from general resolution failures.
      return failOutcome(
        focused.reason === 'terminal'
          ? `Goal "${resolved.goal.goalId.substring(0, 8)}" is already finished and cannot be focused.`
          : `Failed to focus goal: ${resolved.goal.condition}`,
      );
    }
    await session.persist();
    const goal = focused.machine.snapshot();
    return passOutcome(
      `Focused goal: ${goal.condition}\nGoal ID: ${goal.goalId}\nStatus: ${statusTag(goal.status, goal.stopReason)}`,
    );
  }

  // Checkpoint: supports optional leading goal ID addressing, matching `edit`.
  if (command.action === 'checkpoint') {
    const {goalId: namedGoalId, rest: checkpointOperand} = splitLeadingGoalId(
      session.listActiveGoals(),
      command.operand,
    );
    const resolvedCheckpoint = resolveOperandMachine(session, namedGoalId);
    if (resolvedCheckpoint.error) return failOutcome(resolvedCheckpoint.error);
    const machine = resolvedCheckpoint.machine;
    if (!machine) {
      return failOutcome(
        `No active goal. Set one with \`/${commandName} <condition>\`.`,
      );
    }
    const summary = checkpointOperand;
    if (!stripWrappingQuotes(summary).trim()) {
      return failOutcome(
        `Provide a checkpoint summary: \`/${commandName} checkpoint <summary>\``,
      );
    }
    const checkpointGoal = machine.snapshot();
    if (TERMINAL_STATUSES.has(checkpointGoal.status)) {
      return failOutcome(
        `Goal is ${checkpointGoal.status} (terminal) and cannot be checkpointed. ${terminalGuidance(checkpointGoal, commandName)}`,
      );
    }
    const saved = await machine.mutate(
      goal => {
        const checkpoint: GoalProgressNote = {
          timestamp: Date.now(),
          summary,
        };
        goal.lastCheckpoint = checkpoint;
        goal.checkpoints.push(checkpoint);
        if (goal.checkpoints.length > MAX_CHECKPOINTS) {
          goal.checkpoints.splice(0, goal.checkpoints.length - MAX_CHECKPOINTS);
        }
        goal.lastProgressAt = Date.now();
      },
      {
        source: 'slash-command',
        publishAfterAppend: true,
        detail: 'User saved a checkpoint',
        guard: goal => !TERMINAL_STATUSES.has(goal.status),
        // A progress note belongs in history but does not supersede the
        // activation or invalidate its in-flight attachment authorization.
        skipRevision: true,
        historyType: 'mutation',
      },
    );
    if (!saved.ok)
      return failOutcome(saved.error ?? 'Failed to save checkpoint.');
    await session.persist();
    return passOutcome(
      `Checkpoint saved: ${summary}`,
      checkpointGoal.goalId,
      saved.revision,
      checkpointGoal.runId,
    );
  }

  if (command.action === 'add') {
    const createArgs = command.operand;
    const parsed = parseGoalArguments(createArgs);
    if (parsed.errors.length > 0) {
      return failOutcome(parsed.errors.join('\n'));
    }
    if (!parsed.condition) {
      return failOutcome(
        `No objective provided. Use \`/${commandName} add <condition>\`.`,
      );
    }
    if (parsed.condition.length > MAX_GOAL_OBJECTIVE_LENGTH) {
      return failOutcome(
        `Goal objective must be ${MAX_GOAL_OBJECTIVE_LENGTH} characters or fewer.`,
      );
    }

    if (session.prepareGoalUsage)
      await session.prepareGoalUsage(!!parsed.tokenBudget);
    const activeGoals = session.listActiveGoals();
    const unfinishedGoals = activeGoals.filter(
      g => !TERMINAL_STATUSES.has(g.status),
    );
    if (unfinishedGoals.length >= MAX_LIVE_GOALS) {
      return failOutcome(
        `A session may contain at most ${MAX_LIVE_GOALS} live goals.`,
      );
    }

    // Adding a goal does not pause running work; all unfinished goals continue
    // running per idle event. The new goal becomes the focused target.
    const creation = new GoalCreation();
    const machine = session.createGoal(parsed.condition, {
      creation,
      ...parsed.options,
      ...(parsed.tokenBudget ? {tokenBudget: parsed.tokenBudget} : {}),
      kickoffAdmissionPending: options.hasAttachments,
      kickoffPreparation: options.kickoffPreparation,
      userCommandStartedAt,
    });
    let addedRevision = machine.snapshot().revision;
    if (
      parsed.tokenBudget &&
      parsed.tokenBudget > 0 &&
      machine.snapshot().tokenBudget !== parsed.tokenBudget
    ) {
      const budgeted = await machine.mutate(
        goal => {
          goal.tokenBudget = parsed.tokenBudget!;
        },
        {
          source: 'slash-command',
          detail: 'Set token budget',
          guard: goal => goal.revision === addedRevision,
        },
      );
      if (!budgeted.ok)
        return failOutcome(`Failed to add goal: ${budgeted.error}`);
      addedRevision = budgeted.revision!;
    }
    const addedGoal = machine.snapshot();
    await creation.committed();
    const addedPersisted = await session.persist();
    const addedGoalId = addedGoal.goalId;
    if (!addedPersisted) {
      return {
        ok: true,
        text: [
          checkpointWarning(session),
          `Objective: ${parsed.condition}`,
        ].join('\n'),
        targetGoalId: addedGoalId,
        targetRevision: addedRevision,
        targetRunId: addedGoal.runId,
      };
    }
    return {
      ok: true,
      text: `Added and focused new goal: ${parsed.condition}`,
      targetGoalId: addedGoalId,
      targetRevision: addedRevision,
      targetRunId: addedGoal.runId,
    };
  }

  if (command.action === 'sequence') {
    const rest = command.operand;
    const errors: string[] = [];
    const objectives = splitObjectives(rest, errors);
    if (errors.length) return failOutcome(errors[0]);

    if (!objectives.length) {
      return failOutcome(
        `No objectives provided. Use \`/${commandName} sequence <objective 1>; <objective 2>; …\` (separate with \`;\` or newlines).`,
      );
    }
    if (objectives.length > MAX_LIVE_GOALS) {
      return failOutcome(
        `An ordered sequence may contain at most ${MAX_LIVE_GOALS} goals.`,
      );
    }
    if (
      objectives.some(objective => objective.length > MAX_GOAL_OBJECTIVE_LENGTH)
    ) {
      return failOutcome(
        `Each goal objective must be ${MAX_GOAL_OBJECTIVE_LENGTH} characters or fewer.`,
      );
    }

    const first = await session.replaceGoals(objectives[0], {
      mode: 'ordered',
      orderedSuccessors: objectives.slice(1),
      activationStops: options.activationStops,
      kickoffAdmissionPending: options.hasAttachments,
      kickoffPreparation: options.kickoffPreparation,
      userCommandStartedAt,
    });
    const firstGoalId = first.state.goalId;
    const firstRunId = first.state.runId;
    // Never adopt a concurrent edit, pause or resume as the new sequence.
    const firstRevision = 0;
    const saved = await session.persist();
    const lines = [
      ...(!saved ? [checkpointWarning(session)] : []),
      `Started an ordered sequence of ${objectives.length} goal(s):`,
      ...objectives.map((objective, index) => `${index + 1}. ${objective}`),
      '',
      `Focused goal 1: ${objectives[0]}`,
    ];
    return passOutcome(
      lines.join('\n'),
      firstGoalId ?? undefined,
      firstRevision,
      firstRunId,
    );
  }

  const firstWord = command.root;
  if (
    command.action === 'invalid' ||
    (firstWord !== null &&
      NO_ARG_SUBCOMMANDS.has(firstWord) &&
      typeof command.operand === 'string' &&
      command.operand.trim().length > 0)
  ) {
    return failOutcome(
      `\`/${commandName} ${firstWord}\` does not accept additional arguments. Run \`/${commandName} ${firstWord}\` without extra text.`,
    );
  }

  const parsed = parseGoalArguments(trimmed);
  if (parsed.errors.length > 0) {
    return failOutcome(parsed.errors.join('\n'));
  }
  if (!parsed.condition) {
    return failOutcome(
      `No objective provided. Use \`/${commandName} <condition>\` to set a goal.`,
    );
  }
  if (parsed.condition.length > MAX_GOAL_OBJECTIVE_LENGTH) {
    return failOutcome(
      `Goal objective must be ${MAX_GOAL_OBJECTIVE_LENGTH} characters or fewer.`,
    );
  }

  if (
    options.hasAttachments &&
    session.getMachine()?.state.stopReason === 'queued'
  )
    return failOutcome(ATTACHMENT_ACTIVATION_ERROR);
  const machine = await session.replaceGoals(parsed.condition, {
    activationStops: options.activationStops,
    ...parsed.options,
    ...(parsed.tokenBudget ? {tokenBudget: parsed.tokenBudget} : {}),
    kickoffAdmissionPending: options.hasAttachments,
    kickoffPreparation: options.kickoffPreparation,
    userCommandStartedAt,
  });
  // replaceGoals awaits the creation checkpoint before returning. A fresh goal
  // begins at revision zero; taking its revision after that await could adopt a
  // concurrent edit or resume as though it belonged to this older command.
  let createdRevision = 0;
  if (
    machine.state.revision !== createdRevision &&
    !(
      (options.activationStops?.received ||
        (options.kickoffPreparation?.owns(machine) &&
          machine.state.kickoffAdmissionPending)) &&
      pausedAfterActivation(machine.state, createdRevision)
    )
  )
    return failOutcome(
      'Goal changed while the new goal was being saved; the older kickoff was cancelled.',
    );
  if (
    parsed.tokenBudget &&
    parsed.tokenBudget > 0 &&
    machine.snapshot().tokenBudget !== parsed.tokenBudget
  ) {
    const budgeted = await machine.mutate(
      goal => {
        goal.tokenBudget = parsed.tokenBudget!;
      },
      {
        source: 'slash-command',
        detail: 'Set token budget',
        guard: goal => goal.revision === createdRevision,
      },
    );
    if (!budgeted.ok)
      return failOutcome(`Failed to set goal: ${budgeted.error}`);
    createdRevision = budgeted.revision!;
  }
  const createdGoal = machine.snapshot();
  const createdPersisted = await session.persist();

  if (createdGoal.status === 'paused' && createdGoal.stopReason === 'queued') {
    const message = createdPersisted ? '' : checkpointWarning(session) + ' ';
    return {
      ...passOutcome(
        message +
          `Replaced the queued goal: ${parsed.condition}\n${queueHint() ?? stopReasonLabel('queued', commandName)}`,
        createdGoal.goalId,
        createdRevision,
        createdGoal.runId,
      ),
      enteredActive: false,
    };
  }
  const lines = createdPersisted
    ? [`New active goal: ${parsed.condition}`]
    : [checkpointWarning(session), `Objective: ${parsed.condition}`];
  if (parsed.options.successCriteria) {
    lines.push(`Success criteria: ${parsed.options.successCriteria}`);
    lines.push(
      'Completion will be checked: update_goal {status: "complete"} is gated until a verifier attests the success criteria.',
    );
  }
  if (parsed.options.constraints)
    lines.push(`Constraints / non-goals: ${parsed.options.constraints}`);
  if (
    parsed.options.artifactPointers &&
    parsed.options.artifactPointers.length > 0
  ) {
    lines.push(
      `Artifact pointers: ${parsed.options.artifactPointers.join(', ')}`,
    );
  }
  if (parsed.options.mode && parsed.options.mode !== 'normal')
    lines.push(`Mode: ${parsed.options.mode}`);
  lines.push('', 'Start working toward this goal now.');
  lines.push(
    'When the goal is fully satisfied, call update_goal with status "complete". If you are truly blocked and need the user, call update_goal with status "blocked".',
  );
  return passOutcome(
    lines.join('\n'),
    createdGoal.goalId,
    createdRevision,
    createdGoal.runId,
  );
}

// Re-export formatters and parsers for backwards compatibility with existing consumers.
export {
  TUI_MODE_HEADER,
  SERVER_MODE_HEADER,
  formatCommandHeader,
  claimSentence,
  formatStatusHeadline,
  formatStatus,
  formatHistory,
  formatHistoryRaw,
  formatGoalList,
  formatGoalResult,
} from './commands-format.ts';
export {
  CLEAR_COMMANDS,
  STATUS_COMMANDS,
  HISTORY_COMMANDS,
  LIST_COMMANDS,
  NO_ARG_SUBCOMMANDS,
  SUBCOMMAND_ROOTS,
  stripWrappingQuotes,
  parsePositiveInt,
  parseNonNegativeInt,
  splitObjectives,
  parseBudgetShorthand,
  parseGoalArguments,
  isBareGoalObjective,
  canonicalGoalDispatch,
  normalizeObjectiveText,
  readQuotedValue,
} from './commands-args.ts';
