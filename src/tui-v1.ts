/**
 * OpenCode 1.x TUI companion.
 *
 * The server plugin loads from the `opencode.json` plugin array; the TUI
 * companion loads ONLY from the `tui.json` plugin array. Both entries are the
 * bare package name, since 1.x parses a subpath as GitHub shorthand:
 *
 * `opencode.json`: `"plugin": ["fixate-on"]`
 * `tui.json`: `"plugin": ["fixate-on"]`
 *
 * On stock v1 the client.tui.publish channel is contractually silent — the
 * host renders every published envelope as an on-screen toast, so the
 * companion derives truth from persisted state files instead: hydrate once
 * at startup plus a disk refresh loop that diffs revisions each second.
 * Curated moments surface as short toasts via tui-toast-policy.ts, never JSON.
 */

import type {
  TuiPlugin,
  TuiPluginApi,
  TuiPluginMeta,
} from '@opencode-ai/plugin/tui';
import type {PluginOptions} from '@opencode-ai/plugin';
import {createComputed, createRoot, on} from 'solid-js';
import {registerHomeSubmit} from './tui-v1-home.tsx';
import {createV1Dashboard} from './tui-v1-dashboard.ts';
import {goalBinding} from './tui-chords.ts';
import {TERMINAL_STATUSES} from './goal-types.ts';
import {GOAL_COMMAND_TEMPLATE_PREFIX} from './native-agent-config.ts';
import {v1SessionSelection} from './v1-selection.ts';
import {
  createTuiStateStore,
  GOAL_TUI_EVENT_TITLE,
  type GoalTuiEvent,
  type GoalTuiSnapshot,
} from './tui-state.ts';
import {PRODUCT_DISPLAY_NAME} from './tui-components.ts';
import {createDiskRefreshLoop} from './tui-companion-refresh.ts';
import {
  createDegradedModeDetector,
  createGoalWatchdogs,
  isMutatingGoalCommand,
  outcomeNeutralLabel,
} from './tui-action-labels.ts';
import {
  BRIEFING_SESSION_KEY,
  summarizeGoalsNeedingYou,
  shouldToast,
  ToastCoalescer,
} from './tui-toast-policy.ts';
import {
  focusGoalOption,
  resolveFocusedGoal,
  terminalCardHint,
} from './tui-views.ts';
import {soundForEvent} from './tui-sound.ts';

/**
 * Options for the TUI companion plugin. All fields are optional — the TUI
 * works with zero configuration. These options are passed as the second
 * element of the plugin tuple in `tui.json`:
 *
 * ```json
 * ["fixate-on", { "logLevel": "info" }]
 * ```
 */
export interface GoalTuiPluginOptions {
  /**
   * Log verbosity for the TUI companion. `"error"` logs only failures;
   * `"info"` logs initialization and event subscription; `"debug"` logs every
   * applied event.
   * @default "info"
   */
  logLevel?: 'error' | 'info' | 'debug';

  /**
   * Workspace directory to scan for persisted goal state, as
   * `<directory>/<stateRoot>/sessions/<sessionID>/state.json`. Defaults to the
   * open session's directory or the current TUI workspace on Home.
   */
  directory?: string;

  /**
   * Where goal state lives, relative to `directory` or absolute — the same
   * setting the server plugin's `stateRoot` option controls. Set it here too
   * when you set it there (or use `FIXATE_ON_STATE_ROOT`, which both entries
   * see): the companion is a separate plugin entry with its own options.
   * @default ".opencode/goals"
   */
  stateRoot?: string;
}

/**
 * Creates the TUI companion plugin. Subscribes to host events, feeds them
 * into the TuiStateStore, registers a keymap chord layer for goal commands,
 * and renders a reactive dashboard dialog.
 *
 * This function is called by OpenCode's TUI plugin loader when the user
 * registers `fixate-on` in their tui.json.
 */
export const GoalTuiPlugin: TuiPlugin = async (
  api: TuiPluginApi,
  options?: PluginOptions,
  _meta?: TuiPluginMeta,
): Promise<void> => {
  const opts: {
    logLevel: 'error' | 'info' | 'debug';
    directory?: string;
    stateRoot?: string;
  } = {
    logLevel: (options as GoalTuiPluginOptions | undefined)?.logLevel ?? 'info',
    directory: (options as GoalTuiPluginOptions | undefined)?.directory,
    stateRoot: (options as GoalTuiPluginOptions | undefined)?.stateRoot,
  };

  const store = createTuiStateStore();
  let disposed = false;

  const activeSessionID = (): string | null => {
    const route = api.route.current;
    if (
      route.name !== 'session' ||
      !route.params ||
      typeof route.params.sessionID !== 'string'
    ) {
      return null;
    }
    return route.params.sessionID;
  };

  const log = (level: 'error' | 'info' | 'debug', message: string) => {
    if (opts.logLevel === 'error' && level !== 'error') return;
    if (opts.logLevel === 'info' && level === 'debug') return;
    try {
      if (level === 'error') {
        // Use the display name rather than the internal wire marker so users
        // see consistent product branding across all failure surfaces.
        api.ui.toast({
          variant: 'error',
          title: PRODUCT_DISPLAY_NAME,
          message,
          duration: 6000,
        });
      }
      console[level === 'error' ? 'error' : 'log'](
        `[${GOAL_TUI_EVENT_TITLE}/tui] ${message}`,
      );
    } catch {
      // Best-effort logging — failures must not interrupt plugin operation.
    }
  };

  // Every mutating dispatch arms the watchdog; a store event for the same
  // session disarms it. Read-only commands are never armed.
  // The 1.x TUI shares the server config, including our generated main
  // template and subcommands. Never dispatch a same-named unrelated command.
  const commandName = (): string | null => {
    const registered = Object.entries(api.state?.config?.command ?? {}).filter(
      ([name, entry]) =>
        name.trim() &&
        entry?.template?.startsWith(
          `${GOAL_COMMAND_TEMPLATE_PREFIX} $ARGUMENTS\n`,
        ),
    );
    return registered.length === 1 ? registered[0][0] : null;
  };
  const degraded = createDegradedModeDetector();
  const watchdogs = createGoalWatchdogs(
    'v1',
    message => {
      api.ui.toast({
        variant: 'warning',
        title: PRODUCT_DISPLAY_NAME,
        message: degraded.checkDispatch() ?? message,
        duration: 8000,
      });
    },
    undefined,
    commandName,
  );
  store.subscribe(event => {
    degraded.noteSurfaceAlive();
    watchdogs.disarmSession(event.sessionID);
  });

  // A read from Home must never create an empty conversation. Only Add
  // and Sequence can start one, and only once the route can show it.
  const home = registerHomeSubmit(api);
  let creating: Promise<string | null> | undefined;
  const openSession = async (): Promise<string | null> => {
    if (creating) return creating;
    creating = (async () => {
      const {data} = await api.client.session.create({}, {throwOnError: true});
      if (disposed) return null;
      if (api.route.current.name !== 'home')
        throw new Error('The open session changed. Start the goal again.');
      if (!data?.id) throw new Error('Could not create the session.');
      api.route.navigate('session', {sessionID: data.id});
      return data.id;
    })();
    try {
      return await creating;
    } finally {
      creating = undefined;
    }
  };

  // Keep the session selected when the dialog opened, even after navigation.
  const sendGoalCommand = async (
    command: string,
    sessionID: string | null,
    start = false,
  ): Promise<void> => {
    if (disposed) return;
    if (!sessionID && (!start || api.route.current.name !== 'home')) {
      refuseWithReason('Open a session before controlling a goal.');
      return;
    }
    try {
      const name = commandName();
      if (!name)
        throw new Error(
          'Cannot identify the Fixate command. Check the server plugin and command configuration.',
        );
      if (!sessionID && home) {
        await home.start(name, command);
        return;
      }
      sessionID ??= await openSession();
      if (!sessionID || disposed) return;
      if (isMutatingGoalCommand(command)) {
        watchdogs.arm(sessionID, command);
        api.ui.toast({
          variant: 'info',
          title: PRODUCT_DISPLAY_NAME,
          message: outcomeNeutralLabel(command),
        });
      }
      const {model, ...selection} = v1SessionSelection(
        sessionID,
        api.state?.session?.get?.(sessionID),
      );
      await api.client.session.command(
        {
          sessionID,
          command: name,
          arguments: command,
          ...selection,
          ...(model ? {model: `${model.providerID}/${model.modelID}`} : {}),
        },
        {throwOnError: true},
      );
    } catch (error) {
      if (sessionID) watchdogs.cancel(sessionID, command);
      if (disposed) return;
      api.ui.toast({
        variant: 'error',
        title: PRODUCT_DISPLAY_NAME,
        message: `Command failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  function requestChange(sessionID: string | null, command: string) {
    void sendGoalCommand(command, sessionID);
  }

  const dashboard = createV1Dashboard(api, store, commandName, requestChange);

  // Palette and chord verbs explicitly specify the goal they act upon.
  // A bare verb acts on the focused goal, which might not be what the user is inspecting.
  // resolveFocusedGoalId resolves only for the current session, refusing execution
  // if no goal is active rather than guessing across session boundaries.
  const paletteTarget = (
    clearing = false,
  ): {goalId: string; sessionID: string} | {refusal: string} => {
    const sessionID = activeSessionID();
    if (sessionID === null)
      return {refusal: 'Open a session before controlling a goal.'};
    const snaps = store.getSnapshots(sessionID);
    if (snaps.length === 0) return {refusal: 'This session has no goals.'};
    const goal = resolveFocusedGoal(store, sessionID);
    if (!goal) return {refusal: 'This session has no goals.'};
    const hint = terminalCardHint(goal, commandName());
    if (!clearing && hint) return {refusal: hint};
    return {goalId: goal.goalId, sessionID};
  };

  const refuseWithReason = (refusal: string): void => {
    api.ui.toast({
      variant: 'warning',
      title: PRODUCT_DISPLAY_NAME,
      message: refusal,
    });
  };

  const handlePause = (): void => {
    const target = paletteTarget();
    if ('refusal' in target) {
      refuseWithReason(target.refusal);
      return;
    }
    requestChange(target.sessionID, `pause ${target.goalId}`);
  };

  const handleResume = (): void => {
    const target = paletteTarget();
    if ('refusal' in target) {
      refuseWithReason(target.refusal);
      return;
    }
    requestChange(target.sessionID, `resume ${target.goalId}`);
  };

  const handleClear = (): void => {
    const target = paletteTarget(true);
    if ('refusal' in target) {
      refuseWithReason(target.refusal);
      return;
    }
    requestChange(target.sessionID, `clear ${target.goalId}`);
  };

  const handleEdit = (): void => {
    const target = paletteTarget();
    if ('refusal' in target) {
      refuseWithReason(target.refusal);
      return;
    }
    const goalId = target.goalId;
    api.ui.dialog.replace(() =>
      api.ui.DialogPrompt({
        title: 'Edit Goal',
        placeholder: 'Updated objective',
        onConfirm: objective => {
          // Close the modal before dispatching: the low-level replace API does not
          // auto-dismiss on confirm, which would leave the prompt dialog stuck open.
          api.ui.dialog.clear();
          if (!objective?.trim()) return;
          requestChange(target.sessionID, `edit ${goalId} ${objective}`);
        },
      }),
    );
  };

  const handleCheckpoint = (): void => {
    const target = paletteTarget();
    if ('refusal' in target) {
      refuseWithReason(target.refusal);
      return;
    }
    const goalId = target.goalId;
    api.ui.dialog.replace(() =>
      api.ui.DialogPrompt({
        title: 'Save Checkpoint',
        placeholder: 'Checkpoint summary',
        onConfirm: summary => {
          api.ui.dialog.clear();
          if (!summary?.trim()) return;
          requestChange(target.sessionID, `checkpoint ${goalId} ${summary}`);
        },
      }),
    );
  };

  // Register command palette entries and goal chords.
  // The layer is target-less so it stays active even when the prompt text area is focused.
  //
  // Action keys:
  // d = dashboard (avoids collision with <leader>s status)
  // p = pause, r = resume, c = clear, e = edit, k = checkpoint
  const unregisterCommands = api.keymap.registerLayer({
    // Explicitly set namespace: "palette" so commands are indexed by palette filters on v1.
    commands: [
      {
        name: 'fixate-on.dashboard',
        namespace: 'palette',
        slashName: 'goal-dashboard',
        title: `${PRODUCT_DISPLAY_NAME}: Dashboard`,
        description:
          'Open the live goal dashboard (goal status, tokens, turns)',
        category: PRODUCT_DISPLAY_NAME,
        run: () => dashboard.open(activeSessionID()),
      },
      {
        name: 'fixate-on.pause',
        namespace: 'palette',
        slashName: 'goal-pause',
        title: `${PRODUCT_DISPLAY_NAME}: Pause Goal`,
        description: 'Pause the active goal',
        category: PRODUCT_DISPLAY_NAME,
        run: handlePause,
      },
      {
        name: 'fixate-on.resume',
        namespace: 'palette',
        slashName: 'goal-resume',
        title: `${PRODUCT_DISPLAY_NAME}: Resume Goal`,
        description: 'Resume a paused goal',
        category: PRODUCT_DISPLAY_NAME,
        run: handleResume,
      },
      {
        name: 'fixate-on.clear',
        namespace: 'palette',
        slashName: 'goal-clear',
        title: `${PRODUCT_DISPLAY_NAME}: Clear Goal`,
        description: 'Clear the focused goal',
        category: PRODUCT_DISPLAY_NAME,
        run: handleClear,
      },
      {
        name: 'fixate-on.edit',
        namespace: 'palette',
        slashName: 'goal-edit',
        title: `${PRODUCT_DISPLAY_NAME}: Edit Objective`,
        description: 'Edit objective of the active goal',
        category: PRODUCT_DISPLAY_NAME,
        run: handleEdit,
      },
      {
        name: 'fixate-on.checkpoint',
        namespace: 'palette',
        slashName: 'goal-checkpoint',
        title: `${PRODUCT_DISPLAY_NAME}: Save Checkpoint`,
        description: 'Save a checkpoint for the active goal',
        category: PRODUCT_DISPLAY_NAME,
        run: handleCheckpoint,
      },
      {
        name: 'fixate-on.list',
        namespace: 'palette',
        slashName: 'goal-list',
        title: `${PRODUCT_DISPLAY_NAME}: List Goals`,
        description: 'List all active and archived goals',
        category: PRODUCT_DISPLAY_NAME,
        run: () => {
          void sendGoalCommand('list', activeSessionID());
        },
      },
      {
        name: 'fixate-on.history',
        namespace: 'palette',
        slashName: 'goal-history',
        title: `${PRODUCT_DISPLAY_NAME}: Show History`,
        description: 'Show goal history and transition log',
        category: PRODUCT_DISPLAY_NAME,
        run: () => {
          void sendGoalCommand('history', activeSessionID());
        },
      },
      {
        name: 'fixate-on.focus',
        namespace: 'palette',
        slashName: 'goal-focus',
        title: `${PRODUCT_DISPLAY_NAME}: Focus Goal`,
        description: 'Focus a specific goal in the session',
        category: PRODUCT_DISPLAY_NAME,
        run: () => {
          const sessionID = activeSessionID();
          const goals = sessionID
            ? store
                .getSnapshots(sessionID)
                .filter(goal => !TERMINAL_STATUSES.has(goal.status))
            : [];
          if (goals.length === 0) {
            api.ui.toast({
              variant: 'warning',
              title: PRODUCT_DISPLAY_NAME,
              message: 'No active goals to focus.',
            });
            return;
          }
          api.ui.dialog.replace(() =>
            api.ui.DialogSelect({
              title: 'Focus Goal',
              options: goals.map(focusGoalOption),
              onSelect: option => {
                api.ui.dialog.clear();
                requestChange(sessionID, `focus ${option.value}`);
              },
            }),
          );
        },
      },
      {
        name: 'fixate-on.add',
        namespace: 'palette',
        slashName: 'goal-add',
        title: `${PRODUCT_DISPLAY_NAME}: Add Goal`,
        description: 'Add a new goal to the session',
        category: PRODUCT_DISPLAY_NAME,
        run: () => {
          const sessionID = activeSessionID();
          api.ui.dialog.replace(() =>
            api.ui.DialogPrompt({
              title: 'Add New Goal',
              placeholder: 'New goal objective',
              onConfirm: objective => {
                api.ui.dialog.clear();
                if (!objective?.trim()) return;
                void sendGoalCommand(`add ${objective}`, sessionID, true);
              },
            }),
          );
        },
      },
      {
        name: 'fixate-on.sequence',
        namespace: 'palette',
        slashName: 'goal-sequence',
        title: `${PRODUCT_DISPLAY_NAME}: Start Sequence`,
        description: 'Start an ordered sequence of goals',
        category: PRODUCT_DISPLAY_NAME,
        run: () => {
          const sessionID = activeSessionID();
          api.ui.dialog.replace(() =>
            api.ui.DialogPrompt({
              title: 'Start Goal Sequence',
              placeholder: 'Objective 1; Objective 2; Objective 3',
              onConfirm: text => {
                api.ui.dialog.clear();
                if (!text?.trim()) return;
                void sendGoalCommand(`sequence ${text}`, sessionID, true);
              },
            }),
          );
        },
      },
    ],
    bindings: [
      {key: goalBinding('d'), cmd: 'fixate-on.dashboard'},
      {key: goalBinding('p'), cmd: 'fixate-on.pause'},
      {key: goalBinding('r'), cmd: 'fixate-on.resume'},
      {key: goalBinding('c'), cmd: 'fixate-on.clear'},
      {key: goalBinding('e'), cmd: 'fixate-on.edit'},
      {key: goalBinding('k'), cmd: 'fixate-on.checkpoint'},
    ],
  });

  log('info', 'TUI companion initialized — subscribing to goal events.');

  // Sound notifications are additive: dispatch is non-blocking and safe from pipeline failures.
  const playSound = (
    kind: GoalTuiEvent['kind'],
    status?: GoalTuiSnapshot['status'],
  ): void => {
    const soundName = soundForEvent(kind, status);
    if (!soundName) return;
    try {
      void Promise.resolve(
        api.attention.notify({
          message: `Goal ${kind}${status ? ` → ${status}` : ''}`,
          sound: {name: soundName, when: 'always'},
          notification: false,
        }),
      ).catch(() => {
        // Best-effort: audio failures must not interrupt the event pipeline.
      });
    } catch {
      // Best-effort: audio failures must not interrupt the event pipeline.
    }
  };

  // The v1 server transport is silent, so the companion derives goal truth
  // from persisted state files: hydrate once, then poll and diff revisions.
  const coalescer = new ToastCoalescer(
    toast => {
      try {
        api.ui.toast({
          variant: toast.variant,
          title: PRODUCT_DISPLAY_NAME,
          message: toast.message,
          duration: 5000,
        });
      } catch {
        // Host may be shutting down; toasts are additive, never load-bearing.
      }
    },
    Date.now,
    500, // Flush queued notifications periodically even if no new events arrive.
  );
  coalescer.startAutoFlush();

  // /warp and /move can put the session in a different worktree from
  // the TUI process. The SDK routes commands by session ID, but disk
  // reads must follow the host's reactive session directory explicitly.
  const directory = () => {
    if (opts.directory) return opts.directory;
    const id = activeSessionID();
    const session = id ? api.state?.session?.get?.(id) : undefined;
    return session?.directory || api.state?.path?.directory || undefined;
  };
  const reader = (directory?: string) =>
    createDiskRefreshLoop({
      directory,
      stateRoot: opts.stateRoot,
      store,
      intervalMs: 1000,
      onEvent: event => {
        if (shouldToast(event)) playSound(event.kind, event.snapshot?.status);
        coalescer.accept(event, event.sessionID);
      },
    });
  let currentDirectory = directory();
  let refreshLoop = reader(currentDirectory);
  const stopWatching = createRoot(dispose => {
    createComputed(
      on(directory, next => {
        if (disposed || next === currentDirectory) return;
        currentDirectory = next;
        refreshLoop.stop();
        coalescer.reset();
        watchdogs.dispose();
        for (const {sessionID, goalId} of store.getAllSnapshots()) {
          store.applyEvent({
            kind: 'remove',
            sessionID,
            goalId,
            timestamp: Date.now(),
          });
        }
        refreshLoop = reader(next);
        refreshLoop.start();
      }),
    );
    return dispose;
  });

  // The refresh loop's first read seeds the store and its baseline together.
  //
  // The silent baseline suppresses transitional notifications, but active goals awaiting
  // user intervention are still summarized via a one-time initial briefing.

  // Register teardown before awaiting disk reads to capture disposals during hydration.
  api.lifecycle.onDispose(() => {
    disposed = true;
    watchdogs.dispose();
    unregisterCommands();
    stopWatching();
    coalescer.stopAutoFlush();
    refreshLoop.stop();
    home?.dispose();
    dashboard.dispose();
    log('info', 'TUI companion disposed.');
  });

  const initial = refreshLoop;
  await initial.tick();
  if (!disposed && refreshLoop === initial) {
    const snapshots = refreshLoop.getSnapshots();
    log('info', `Hydrated ${snapshots.length} goal(s) from persisted state.`);
    // An unreadable initial scan leaves the baseline unset; polling retries it.
    refreshLoop.start();

    const briefing = summarizeGoalsNeedingYou(snapshots);
    if (briefing) {
      log('info', `Briefing: ${briefing.message}`);
      coalescer.brief(BRIEFING_SESSION_KEY, briefing);
    }
  }
};

/** The 1.x-only module shape; the shipped entry is `src/tui.ts`. */
const goalTuiPluginModule = {
  id: 'fixate-on-tui',
  tui: GoalTuiPlugin,
};

export default goalTuiPluginModule;
