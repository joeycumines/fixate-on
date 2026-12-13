import type {TuiPluginApi} from '@opencode-ai/plugin/tui';
import {batch, createSignal} from 'solid-js';
import {TERMINAL_STATUSES} from './goal-types.ts';
import {PRODUCT_DISPLAY_NAME} from './tui-components.ts';
import type {GoalTuiSnapshot, TuiStateStore} from './tui-state.ts';
import {GoalDetail} from './tui-v1-goal-detail.tsx';
import {
  formatGoalStatusDashboard,
  goalListRow,
  newGoalHint,
  resolveFocusedGoalId,
} from './tui-views.ts';

const actions = [
  {title: 'Pause', value: 'pause', description: 'Pause this goal'},
  {title: 'Resume', value: 'resume', description: 'Resume this goal'},
  {title: 'Focus', value: 'focus', description: 'Focus this goal'},
  {title: 'Edit Objective', value: 'edit', description: 'Change the objective'},
  {title: 'Checkpoint', value: 'checkpoint', description: 'Save a checkpoint'},
  {title: 'Clear', value: 'clear', description: 'Clear this goal'},
  {title: '← Back to Goals', value: 'back', description: 'Return to goal list'},
];
const terminalActions = actions.filter(
  ({value}) => value === 'clear' || value === 'back',
);

// The host clips inline descriptions to whatever space the title leaves.
// The fixed footer keeps short values legible. Details retain every limit.
function listRow(
  goal: GoalTuiSnapshot,
  index: number,
  sessionID: string | null,
  width: number,
) {
  const row = goalListRow(goal, index, sessionID);
  const available = Math.min(width - 2, 116) - 10;
  if (Bun.stringWidth(row.title + ' ' + row.description) <= available)
    return row;
  const summary =
    goal.sessionID === sessionID
      ? `${goal.totalTokens} tokens · ${goal.turnCount} ${goal.turnCount === 1 ? 'turn' : 'turns'}`
      : `${goal.sessionID} · read only`;
  const footer =
    Bun.stringWidth(summary) + 28 <= available
      ? summary
      : goal.sessionID !== sessionID && available >= 29
        ? 'read only'
        : undefined;
  return {title: row.title, footer};
}

export function createV1Dashboard(
  api: TuiPluginApi,
  store: TuiStateStore,
  commandName: () => string | null,
  requestChange: (sessionID: string, command: string) => void,
) {
  const {dialog} = api.ui;
  let unsubscribe: (() => void) | undefined;
  let generation = 0;

  const release = () => {
    generation++;
    unsubscribe?.();
    unsubscribe = undefined;
  };

  function open(sessionID: string | null) {
    release();
    let refresh: (() => void) | undefined;
    const [width, setWidth] = createSignal(api.renderer?.width ?? 118);
    const resize = (columns: number) => setWidth(columns);
    api.renderer?.on('resize', resize);
    // One subscription for the whole navigation chain. Replacing a dialog
    // synchronously closes its predecessor, even on internal navigation.
    const stop = store.subscribe(() => refresh?.());
    unsubscribe = () => {
      stop();
      api.renderer?.off('resize', resize);
    };

    function show(
      render: (current: () => boolean) => ReturnType<typeof api.ui.DialogAlert>,
      update?: () => void,
      size: 'medium' | 'large' | 'xlarge' = 'medium',
    ) {
      const page = ++generation;
      const current = () => page === generation;
      refresh = update;
      dialog.replace(
        () => render(current),
        () => {
          if (current()) release();
        },
      );
      if (current()) dialog.setSize(size);
    }

    const rows = () => {
      const local = sessionID ? store.getSnapshots(sessionID) : [];
      return local.length
        ? local
        : store.getAllSnapshots().filter(s => s.origin === 'disk');
    };

    function list() {
      const initial = rows();
      if (!initial.length) {
        show(
          () =>
            api.ui.DialogAlert({
              title: PRODUCT_DISPLAY_NAME,
              message: 'No active goals. ' + newGoalHint(commandName()),
            }),
          () => {
            if (rows().length) list();
          },
        );
        return;
      }
      const [goals, setGoals] = createSignal(initial);
      const [focused, setFocused] = createSignal(
        resolveFocusedGoalId(store, sessionID) ?? undefined,
      );
      const value = (snap: GoalTuiSnapshot) =>
        goals().some(
          other =>
            other.goalId === snap.goalId && other.sessionID !== snap.sessionID,
        )
          ? snap.sessionID + '/' + snap.goalId
          : snap.goalId;
      show(
        current =>
          api.ui.DialogSelect({
            title: PRODUCT_DISPLAY_NAME,
            get current() {
              return focused();
            },
            get options() {
              return goals().map((snap, index) => ({
                ...listRow(snap, index, sessionID, width()),
                value: value(snap),
              }));
            },
            onSelect: option => {
              if (!current()) return;
              const selected = goals().find(s => value(s) === option.value);
              if (selected) detail(selected);
            },
          }),
        () => {
          const next = rows();
          if (!next.length) return list();
          batch(() => {
            setGoals(next);
            setFocused(resolveFocusedGoalId(store, sessionID) ?? undefined);
          });
        },
        'xlarge',
      );
    }

    function detail(target: GoalTuiSnapshot) {
      const {goalId, sessionID: owner} = target;
      const snap = store.getSnapshot(owner, goalId);
      if (!snap) return list();
      const [goal, setGoal] = createSignal(snap);
      const canControl = owner === sessionID;
      show(
        current =>
          GoalDetail(api, {
            title: 'Goal: ' + goalId.slice(0, 8),
            get message() {
              const sections = formatGoalStatusDashboard(
                [goal()],
                sessionID,
                commandName(),
              );
              const lines = sections.map(section => section.text);
              if (!canControl)
                lines.push("Open this goal's session to control it.");
              return lines.join('\n\n');
            },
            onConfirm: canControl
              ? () => {
                  if (current()) menu(goal());
                }
              : undefined,
          }),
        () => {
          const next = store.getSnapshot(owner, goalId);
          if (next) setGoal(next);
          else list();
        },
        'xlarge',
      );
    }

    function prompt(target: GoalTuiSnapshot, verb: 'edit' | 'checkpoint') {
      const editing = verb === 'edit';
      show(current =>
        api.ui.DialogPrompt({
          title: editing ? 'Edit Goal' : 'Save Checkpoint',
          placeholder: editing ? 'Updated objective' : 'Checkpoint summary',
          onConfirm: text => {
            if (!current()) return;
            const latest = store.getSnapshot(target.sessionID, target.goalId);
            if (!latest) return list();
            if (!text?.trim() || TERMINAL_STATUSES.has(latest.status))
              return menu(latest);
            requestChange(
              latest.sessionID,
              verb + ' ' + latest.goalId + ' ' + text,
            );
            detail(latest);
          },
        }),
      );
    }

    function menu(target: GoalTuiSnapshot) {
      const {goalId, sessionID: owner} = target;
      const terminal = TERMINAL_STATUSES.has(target.status);
      const choices = terminal ? terminalActions : actions;
      show(
        current =>
          api.ui.DialogSelect({
            title: 'Actions: ' + goalId.slice(0, 8),
            options: choices,
            onSelect: ({value}) => {
              if (!current() || !choices.some(choice => choice.value === value))
                return;
              if (value === 'back') return list();
              if (value === 'edit' || value === 'checkpoint')
                return prompt(target, value);
              requestChange(owner, value + ' ' + goalId);
              if (value === 'clear') dialog.clear();
              else detail(target);
            },
          }),
        () => {
          const latest = store.getSnapshot(owner, goalId);
          if (!latest) return list();
          if (terminal !== TERMINAL_STATUSES.has(latest.status)) menu(latest);
        },
      );
    }
    list();
  }

  return {
    open,
    dispose() {
      if (!unsubscribe) return;
      release();
      dialog.clear();
    },
  };
}
