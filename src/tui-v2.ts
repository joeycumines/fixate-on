/**
 * v2 TUI companion entrypoint.
 *
 * Exports the plugin object initialized by the opencode2 host. A shared disk
 * reader hydrates silently and handles refreshes while live metadata supplies
 * tool results. The route and keymap consume that one store.
 */

import {TERMINAL_STATUSES} from './goal-types.ts';
import {createTuiStateStore, GOAL_TUI_EVENT_TITLE} from './tui-state.ts';
import {PRODUCT_DISPLAY_NAME} from './tui-components.ts';
import {
  dashboardFooterText,
  dashboardGoalActions,
  focusGoalOption,
  formatGoalStatusDashboard,
  newGoalHint,
  resolveFocusedGoalId,
  resolveFocusedGoal,
  terminalCardHint,
} from './tui-views.ts';
import {createV2Actions} from './tui-v2-actions.ts';
import type {V2Context} from './tui-v2-context.ts';
import {
  DashboardRoute,
  type HostTheme,
  type ScrollHandlers,
} from './tui-dashboard-route.tsx';
import {createSignal, onCleanup, untrack} from 'solid-js';
import {type V2EventContext, wireV2Events} from './tui-v2-events.ts';
import {wireGoalCommandOutput} from './tui-v2-command-output.ts';
import {showGoalCommandReceipt} from './tui-v2-receipt-dialog.tsx';
import {createStateRootResolver} from './tui-v2-state-root.ts';

import {goalBinding, goalShortcut} from './tui-chords.ts';

/**
 * Extracts `.directory` from a host response, handling both raw objects
 * and `{ data: ... }` response envelopes.
 */
function unwrapDirectory(out: unknown): string | undefined {
  if (!out || typeof out !== 'object') return undefined;
  const direct = out as {
    directory?: unknown;
    location?: {directory?: unknown};
    data?: unknown;
  };
  if (typeof direct.directory === 'string' && direct.directory)
    return direct.directory;
  if (direct.location && typeof direct.location === 'object') {
    const l = direct.location as {directory?: unknown};
    if (typeof l.directory === 'string' && l.directory) return l.directory;
  }
  if (direct.data && typeof direct.data === 'object')
    return unwrapDirectory(direct.data);
  return undefined;
}

export const GoalTuiPluginV2 = {
  id: 'fixate-on-tui',

  async setup(context: V2Context) {
    // When loaded through the server plugin path, keymap/ui/data are unavailable.
    // Return a no-op cleanup early and only perform setup in the TUI context.
    if (!context.keymap || typeof context.keymap.layer !== 'function') {
      return () => {};
    }

    const opts = {
      logLevel: (context.options?.logLevel as string) ?? 'info',
      // Overrides the state root the server plugin reports over RPC.
      stateRoot: context.options?.stateRoot as string | undefined,
      // When running from source (e.g., `bun run dev`), the host process cwd points
      // to the source checkout rather than the workspace opened by the user.
      // Use workspaceDirectory to ensure disk operations match the server plugin's directory.
      workspaceDirectory:
        typeof context.options?.workspaceDirectory === 'string' &&
        context.options.workspaceDirectory.trim()
          ? context.options.workspaceDirectory.trim()
          : undefined,
    };

    const store = createTuiStateStore();

    const activeSessionID = (): string | null => {
      const route = context.ui.router.current();
      if (route.type !== 'session' || !route.sessionID) return null;
      return route.sessionID;
    };

    const log = (level: string, message: string) => {
      if (opts.logLevel === 'error' && level !== 'error') return;
      if (opts.logLevel === 'info' && level === 'debug') return;
      try {
        if (level === 'error') {
          context.ui.toast.show({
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
        // Logging failures should not interrupt execution.
      }
    };

    const [feedback, setFeedback] = createSignal<string>();
    const actions = createV2Actions(context, message => {
      if (!dashboardOpen || !scrollHandlers) return false;
      setFeedback(message);
      return true;
    });

    const stateRoots = createStateRootResolver({
      explicit: opts.stateRoot,
      client: context.client,
    });

    const lastHydration: {dir?: string; count: number; evidence?: string} = {
      count: 0,
    };

    /**
     * Resolves the workspace directory in priority order:
     * 1. Explicitly configured `workspaceDirectory`
     * 2. Host reactive location (`context.location.directory`)
     * 3. Server location endpoint (`client.location.get`)
     * 4. Active session's location metadata (`client.session.get`)
     */
    const resolveWorkspaceDir = async (): Promise<string | undefined> => {
      const evidence: string[] = [];
      if (opts.workspaceDirectory) return opts.workspaceDirectory;
      const direct = context.location?.directory;
      if (direct) return direct;
      evidence.push('reactive-location:none');
      try {
        const client = context.client as {
          location?: {get?: () => Promise<unknown>};
          session?: {get?: (input: unknown) => Promise<unknown>};
        };
        const locOut = await client.location?.get?.();
        const locDir = unwrapDirectory(locOut);
        if (locDir) return locDir;
        evidence.push(
          `location.get=${JSON.stringify(locOut)?.slice(0, 120) ?? 'undefined'}`,
        );
      } catch (err) {
        evidence.push(
          `location.get=threw:${err instanceof Error ? err.message : String(err)}`.slice(
            0,
            140,
          ),
        );
      }
      const sid = activeSessionID();
      if (sid) {
        try {
          const sessOut = await (
            context.client as {
              session?: {get?: (input: unknown) => Promise<unknown>};
            }
          ).session?.get?.({sessionID: sid});
          const sessDir = unwrapDirectory(sessOut);
          if (sessDir) return sessDir;
          evidence.push(
            `session.get=${JSON.stringify(sessOut)?.slice(0, 120) ?? 'undefined'}`,
          );
        } catch (err) {
          evidence.push(
            `session.get=threw:${err instanceof Error ? err.message : String(err)}`.slice(
              0,
              140,
            ),
          );
        }
      } else {
        evidence.push('no-active-session');
      }
      lastHydration.evidence = evidence.join(' | ');
      return undefined;
    };

    let events: ReturnType<typeof wireV2Events> | null = null;

    const ensureHydrated = async (): Promise<void> => {
      // refresh awaits the shared root lookup and disk read. An empty
      // workspace is a valid result and the live subscription follows changes.
      const dir = await events?.refresh();
      if (stateRoots.isDisposed()) return;
      lastHydration.dir = dir;
      lastHydration.count = store.getAllSnapshots().length;
    };

    const sendGoalCommand = (command: string, sessionID = dashboardSession()) =>
      actions.send(command, sessionID);

    const focusCard = (goalId: string) => {
      const sid = dashboardSession();
      if (
        sid &&
        store
          .getSnapshots(sid)
          .some(
            goal =>
              goal.goalId === goalId && !TERMINAL_STATUSES.has(goal.status),
          )
      )
        void sendGoalCommand(`focus ${goalId}`, sid);
    };

    // DashboardRoute renders full goal cards, status gauges, and actions.
    const dashboardRouteName = 'goal-dashboard';

    const dashboardSections = (): {title: string; text: string}[] => {
      const sid = dashboardSessionID ?? activeSessionID();
      let snaps = sid ? store.getSnapshots(sid) : [];
      if (snaps.length === 0) {
        snaps = store.getAllSnapshots();
      }
      if (snaps.length === 0) {
        if (opts.logLevel === 'debug') {
          log(
            'debug',
            `hydration evidence: dir=${lastHydration.dir ?? 'unresolved'} snapshots=${lastHydration.count}${lastHydration.evidence ? ` ${lastHydration.evidence}` : ''}`,
          );
        }
        return [];
      }
      return formatGoalStatusDashboard(
        snaps,
        sid ?? null,
        actions.commandName(sid),
      );
    };

    const commandName = () => actions.commandName(dashboardSession());
    const emptyDashboard = () =>
      `No goals found on disk for this workspace${lastHydration.dir ? ` (checked ${lastHydration.dir})` : ''}. ${newGoalHint(commandName())}`;

    // Only display goal control keybindings in the footer if an active goal belongs
    // to the targeted session, preventing actions against foreign sessions.
    // Mounting the modal adds a keymap layer and invalidates the host's
    // shortcut selector. Do not resubscribe the mounting computation to it.
    const shortcut = (id: string, key: string) =>
      untrack(() => context.keymap.shortcuts?.('fixate-on.' + id)?.[0]) ||
      goalShortcut(key);
    const dashboardFooter = (
      targetSessionID: () => string | null,
      dismiss = 'esc close',
    ): string =>
      dashboardFooterText(
        resolveFocusedGoal(store, targetSessionID()),
        shortcut('dashboard', 'd'),
        shortcut('pause', 'p'),
        shortcut('resume', 'r'),
        shortcut('clear', 'c'),
        dismiss,
      );

    let dashboardRouteDispose: (() => void) | null = null;
    try {
      dashboardRouteDispose = context.ui.router.register({
        name: dashboardRouteName,
        render: () => {
          // SolidJS reactivity: trigger view updates on store events without route re-navigation.
          const [rev, setRev] = createSignal(0);
          const unsub = store.subscribe(() => setRev(r => r + 1));
          onCleanup(() => {
            routeScroll = null;
            if (!dashboardOpen) dashboardSessionID = null;
            try {
              unsub();
            } catch {
              // Teardown is best-effort.
            }
          });
          // Plugin pages have no host modal to supply Escape. Scope this
          // binding to the page's Solid owner and the host's base input mode.
          const closePage = () => context.ui.router.navigate({type: 'home'});
          context.keymap.layer(() => ({
            commands: [
              {bind: 'escape', title: 'Close goal dashboard', run: closePage},
            ],
          }));
          // The theme is read reactively (not hoisted out of the render) so a
          // host theme swap repaints the dashboard with the new dialog surface.
          const theme = () => dialogTheme();
          const sections = () => {
            rev();
            return dashboardSections();
          };
          const snapshots = () => {
            rev();
            const sid = dashboardSession();
            let snaps = sid ? store.getSnapshots(sid) : [];
            if (snaps.length === 0) snaps = store.getAllSnapshots();
            return snaps;
          };
          const focusedGoalId = () => {
            rev();
            const sid = dashboardSession();
            return resolveFocusedGoalId(store, sid ?? null);
          };
          const viewSessionID = (): string | null => {
            rev();
            return dashboardSession();
          };
          const hydrationText = () => {
            const s = snapshots();
            return s.length === 0 ? emptyDashboard() : undefined;
          };
          return DashboardRoute({
            commandName,
            sections,
            snapshots,
            activeSessionID: viewSessionID,
            focusedGoalId,
            onSelectGoal: focusCard,
            ...dashboardGoalActions(
              store,
              dashboardSession,
              c => void sendGoalCommand(c),
            ),
            onFocus: focusCard,
            onClose: closePage,
            registerScrollCommands: handlers => {
              routeScroll = handlers;
            },
            theme,
            get footer() {
              rev();
              return dashboardFooter(dashboardSession, 'esc home');
            },
            get hydrationText() {
              return hydrationText();
            },
          });
        },
      });
    } catch {
      dashboardRouteDispose = null;
    }

    let dashboardGeneration = 0;
    let dashboardOpen = false;
    let dashboardSessionID: string | null = null;
    let dashboardUnsubscribe: (() => void) | null = null;
    let scrollHandlers: ScrollHandlers | null = null;
    let routeScroll: ScrollHandlers | null = null;
    const scrollTarget = () => {
      if (dashboardOpen && scrollHandlers) return scrollHandlers;
      if (context.keymap.mode && context.keymap.mode.current() !== 'base')
        return null;
      return routeScroll;
    };

    /** Resolves the theme on the dialog surface, where the dashboard renders. */
    const dialogTheme = (): HostTheme => {
      const raw = (context.theme ?? {}) as HostTheme;
      try {
        return typeof raw.surface === 'function' ? raw.surface('dialog') : raw;
      } catch {
        return raw;
      }
    };

    const isDashboardRouteActive = (): boolean => {
      try {
        const cur = context.ui.router.current();
        return cur?.type === 'plugin' && cur?.name === dashboardRouteName;
      } catch {
        return false;
      }
    };

    // Resolves the session for the dashboard. On custom routes, activeSessionID
    // is null, so fall back to the stored dashboardSessionID.
    const dashboardSession = (): string | null =>
      dashboardOpen || isDashboardRouteActive()
        ? dashboardSessionID
        : activeSessionID();

    /**
     * Renders or repaints the DashboardRoute within a host dialog.
     * Uses generation counters to ensure onClose callbacks from superseded repaints are ignored.
     */
    const repaintDashboard = (): void => {
      if (!dashboardOpen) return;
      const generation = ++dashboardGeneration;

      const renderContent = () => {
        // Modal scroll layer beats OpenCode 2.x Session's global `session.page.up`/
        // `session.page.down` bindings, which otherwise dismiss the active dialog
        // on PageUp/PageDown.
        try {
          context.keymap.layer(() => ({
            mode: 'modal',
            enabled: () =>
              dashboardOpen &&
              scrollHandlers !== null &&
              generation === dashboardGeneration,
            commands: [
              {
                bind: 'up',
                title: 'Scroll dashboard up',
                group: PRODUCT_DISPLAY_NAME,
                run: () => {
                  try {
                    scrollHandlers?.up();
                  } catch {
                    // Best-effort scroll; ignore detached refs.
                  }
                },
              },
              {
                bind: 'down',
                title: 'Scroll dashboard down',
                group: PRODUCT_DISPLAY_NAME,
                run: () => {
                  try {
                    scrollHandlers?.down();
                  } catch {
                    // Best-effort scroll; ignore detached refs.
                  }
                },
              },
              {
                bind: 'pageup',
                title: 'Page dashboard up',
                group: PRODUCT_DISPLAY_NAME,
                run: () => {
                  try {
                    scrollHandlers?.pageUp();
                  } catch {
                    // Best-effort scroll; ignore detached refs.
                  }
                },
              },
              {
                bind: 'pagedown',
                title: 'Page dashboard down',
                group: PRODUCT_DISPLAY_NAME,
                run: () => {
                  try {
                    scrollHandlers?.pageDown();
                  } catch {
                    // Best-effort scroll; ignore detached refs.
                  }
                },
              },
            ],
          }));
        } catch {
          // Hosts without runtime modal layers fall back to the global scroll commands.
        }
        return DashboardRoute({
          commandName,
          sections: dashboardSections,
          snapshots: () => {
            const s = dashboardSessionID ?? activeSessionID();
            let snaps = s ? store.getSnapshots(s) : [];
            if (snaps.length === 0) snaps = store.getAllSnapshots();
            return snaps;
          },
          focusedGoalId: () => {
            const s = dashboardSessionID ?? activeSessionID();
            return resolveFocusedGoalId(store, s ?? null);
          },
          activeSessionID: dashboardSession,
          onSelectGoal: focusCard,
          ...dashboardGoalActions(
            store,
            () => dashboardSessionID ?? activeSessionID(),
            c => void sendGoalCommand(c),
          ),
          onFocus: focusCard,
          onClose: () => {
            dashboardOpen = false;
            dashboardSessionID = null;
            scrollHandlers = null;
            if (dashboardUnsubscribe) {
              try {
                dashboardUnsubscribe();
              } catch {
                // Teardown is best-effort.
              }
              dashboardUnsubscribe = null;
            }
            try {
              context.ui.dialog.clear();
            } catch {
              // Dialog might already be dismissed.
            }
          },
          registerScrollCommands: handlers => {
            scrollHandlers = handlers;
          },
          theme: () => dialogTheme(),
          get feedback() {
            return feedback();
          },
          footer: dashboardFooter(dashboardSession),
          hydrationText:
            store.getAllSnapshots().length === 0 ? emptyDashboard() : undefined,
        });
      };

      const onClose = () => {
        if (generation === dashboardGeneration) {
          dashboardOpen = false;
          dashboardSessionID = null;
          scrollHandlers = null;
          if (dashboardUnsubscribe) {
            try {
              dashboardUnsubscribe();
            } catch {
              // Teardown is best-effort.
            }
            dashboardUnsubscribe = null;
          }
        }
      };

      context.ui.dialog.show(renderContent, onClose);
      // show() resets dialog size and centering on OpenCode 2.x; apply sizing
      // afterward so the dashboard renders in the full xlarge centered cockpit.
      try {
        context.ui.dialog.set({size: 'xlarge', centered: true});
      } catch {
        // Dialog sizing is optional and host-dependent.
      }
    };

    const renderDashboard = async (): Promise<void> => {
      if (isDashboardRouteActive()) {
        await ensureHydrated();
        return;
      }
      const sid = activeSessionID();
      if (
        (sid && store.getSnapshots(sid).length === 0) ||
        (!sid && store.getAllSnapshots().length === 0)
      ) {
        await ensureHydrated();
      }

      if (stateRoots.isDisposed() || activeSessionID() !== sid) return;
      setFeedback(undefined);
      dashboardOpen = true;
      dashboardSessionID = sid;

      repaintDashboard();

      if (dashboardUnsubscribe) {
        try {
          dashboardUnsubscribe();
        } catch {
          // Teardown is best-effort.
        }
      }
      dashboardUnsubscribe = store.subscribe(event => {
        if (!dashboardOpen) return;
        const targetSid = dashboardSessionID ?? activeSessionID();
        if (
          targetSid &&
          event.sessionID !== targetSid &&
          store.getSnapshots(targetSid).length
        )
          return;
        setFeedback(undefined);
        repaintDashboard();
      });
    };

    /**
     * Dispatches keymap actions targeting the goal focused in the current dashboard context.
     * Uses `dashboardSession()` rather than `activeSessionID()` because `activeSessionID()`
     * is null when the dashboard route itself is active.
     */
    const keymapTarget = async (clearing = false) => {
      const sid = dashboardSession();
      if (sid === null) {
        actions.warn();
        return;
      }
      let goal = resolveFocusedGoal(store, sid);
      if (!goal) {
        await events?.refresh();
        goal = resolveFocusedGoal(store, sid);
      }
      if (!goal) {
        actions.warn('This session has no goals.');
        return;
      }
      const hint = terminalCardHint(goal, actions.commandName(sid));
      if (!clearing && hint) {
        actions.warn(hint);
        return;
      }
      return {sid, goalId: goal.goalId};
    };

    const keymapDispatch = async (verb: 'pause' | 'resume' | 'clear') => {
      const target = await keymapTarget(verb === 'clear');
      if (target) await sendGoalCommand(`${verb} ${target.goalId}`, target.sid);
    };

    const keymapPromptThen = async (
      verb: 'edit' | 'checkpoint',
      prompt: () => Promise<string | undefined>,
    ): Promise<void> => {
      const target = await keymapTarget();
      if (!target) return;
      const operand = await prompt();
      if (operand?.trim())
        await sendGoalCommand(
          `${verb} ${target.goalId} ${operand}`,
          target.sid,
        );
    };

    // OpenCode 2.x gates command reachability by the active input mode: the palette
    // and other modals push their own mode, so a base-mode layer vanishes from the
    // palette the moment it opens. The layer must be global to stay reachable.
    // The filtered palette reserves room for group and shortcuts. Keep the
    // product name in the searchable title only so both chords fit beside it.
    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'fixate-on.dashboard',
          title: `${PRODUCT_DISPLAY_NAME}: Dashboard`,
          description: 'Open the live goal dashboard',
          palette: true,
          bind: goalBinding('d'),
          run: async () => {
            await renderDashboard();
          },
        },
        {
          id: 'fixate-on.pause',
          title: `${PRODUCT_DISPLAY_NAME}: Pause Goal`,
          description: 'Pause the active goal',
          palette: true,
          bind: goalBinding('p'),
          run: async () => {
            await keymapDispatch('pause');
          },
        },
        {
          id: 'fixate-on.resume',
          title: `${PRODUCT_DISPLAY_NAME}: Resume Goal`,
          description: 'Resume a paused goal',
          palette: true,
          bind: goalBinding('r'),
          run: async () => {
            await keymapDispatch('resume');
          },
        },
        {
          id: 'fixate-on.clear',
          title: `${PRODUCT_DISPLAY_NAME}: Clear Goal`,
          description: 'Clear the focused goal',
          palette: true,
          bind: goalBinding('c'),
          run: async () => {
            await keymapDispatch('clear');
          },
        },
        {
          id: 'fixate-on.list',
          title: `${PRODUCT_DISPLAY_NAME}: List Goals`,
          description: 'List all active and archived goals',
          palette: true,
          run: async () => {
            await sendGoalCommand('list');
          },
        },
        {
          id: 'fixate-on.history',
          title: `${PRODUCT_DISPLAY_NAME}: Show History`,
          description: 'Show goal history and transition log',
          palette: true,
          run: async () => {
            await sendGoalCommand('history');
          },
        },
        {
          id: 'fixate-on.edit',
          title: `${PRODUCT_DISPLAY_NAME}: Edit Objective`,
          description: 'Edit objective of the active goal',
          palette: true,
          bind: goalBinding('e'),
          run: async () => {
            await keymapPromptThen('edit', () =>
              context.ui.dialog.prompt({
                title: 'Edit Goal',
                placeholder: 'Updated objective',
              }),
            );
          },
        },
        {
          id: 'fixate-on.checkpoint',
          title: `${PRODUCT_DISPLAY_NAME}: Save Checkpoint`,
          description: 'Save a checkpoint for the active goal',
          palette: true,
          bind: goalBinding('k'),
          run: async () => {
            await keymapPromptThen('checkpoint', () =>
              context.ui.dialog.prompt({
                title: 'Save Checkpoint',
                placeholder: 'Checkpoint summary',
              }),
            );
          },
        },
        {
          id: 'fixate-on.focus',
          title: `${PRODUCT_DISPLAY_NAME}: Focus Goal`,
          description: 'Focus a specific goal in the session',
          palette: true,
          bind: goalBinding('f'),
          run: async () => {
            const sid = dashboardSession();
            let goals = sid ? store.getSnapshots(sid) : [];
            if (goals.length === 0 && sid) {
              await ensureHydrated();
              goals = store.getSnapshots(sid);
            }
            goals = goals.filter(goal => !TERMINAL_STATUSES.has(goal.status));
            if (goals.length === 0) {
              actions.warn('No active goals to focus.');
              return;
            }
            const goalId = await context.ui.dialog.select({
              title: 'Focus Goal',
              options: goals.map(focusGoalOption),
            });
            if (goalId) {
              await sendGoalCommand(`focus ${goalId}`, sid);
            }
          },
        },
        {
          id: 'fixate-on.add',
          title: `${PRODUCT_DISPLAY_NAME}: Add Goal`,
          description: 'Add a new goal to the session',
          palette: true,
          bind: goalBinding('a'),
          run: async () => {
            const start = actions.start(dashboardSession());
            const obj = await context.ui.dialog.prompt({
              title: 'Add New Goal',
              placeholder: 'New goal objective',
            });
            if (obj?.trim()) {
              await start(`add ${obj}`);
            }
          },
        },
        {
          id: 'fixate-on.sequence',
          title: `${PRODUCT_DISPLAY_NAME}: Start Sequence`,
          description: 'Start an ordered sequence of goals',
          palette: true,
          run: async () => {
            const start = actions.start(dashboardSession());
            const t = await context.ui.dialog.prompt({
              title: 'Start Goal Sequence',
              placeholder: 'Objective 1; Objective 2; Objective 3',
            });
            if (t?.trim()) {
              await start(`sequence ${t}`);
            }
          },
        },
        {
          id: 'fixate-on.handback',
          title: `${PRODUCT_DISPLAY_NAME}: Handback`,
          description: 'Generate reviewable diff and handback deliverables',
          palette: true,
          bind: goalBinding('h'),
          run: async () => {
            await sendGoalCommand('handback');
          },
        },
        {
          id: 'fixate-on.review-payload',
          title: `${PRODUCT_DISPLAY_NAME}: External Review Payload`,
          description: 'Generate paste-ready external review payload',
          palette: true,
          run: async () => {
            await sendGoalCommand('review-payload');
          },
        },
        // A modal has its own layer to beat the host's session bindings.
        // These bindings also drive the standalone dashboard page.
        ...(
          [
            ['up', 'up', 'up', 'Up'],
            ['down', 'down', 'down', 'Down'],
            ['page-up', 'pageup', 'pageUp', 'Page Up'],
            ['page-down', 'pagedown', 'pageDown', 'Page Down'],
          ] as const
        ).map(([id, bind, move, label]) => ({
          id: 'fixate-on.scroll.' + id,
          title: PRODUCT_DISPLAY_NAME + ': Scroll Dashboard ' + label,
          group: PRODUCT_DISPLAY_NAME,
          bind,
          enabled: () => scrollTarget() !== null,
          run: () => scrollTarget()?.[move](),
        })),
      ],
    }));

    log('info', 'TUI companion initialized (v2) — subscribing to goal events.');

    // Begin polling only after registration succeeds. Keymap callbacks run
    // after setup and share this reader when they need an up-to-date target.
    events = wireV2Events({
      context: context as unknown as V2EventContext,
      workspaceDirectory: opts.workspaceDirectory,
      store,
      stateRoots,
      resolveWorkspaceDir,
      disarmWatchdogs: actions.confirm,
      log,
    });

    let disposeReceipt: (() => void) | undefined;
    const disposeOutput = wireGoalCommandOutput(context, text => {
      disposeReceipt = showGoalCommandReceipt(context, text);
    });

    return () => {
      dashboardOpen = false;
      dashboardUnsubscribe?.();
      dashboardUnsubscribe = null;
      scrollHandlers = null;
      routeScroll = null;
      disposeOutput();
      disposeReceipt?.();
      events?.dispose();
      actions.dispose();
      if (dashboardRouteDispose) {
        try {
          dashboardRouteDispose();
        } catch {
          // Best-effort cleanup.
        }
      }
    };
  },
};

export default GoalTuiPluginV2;
