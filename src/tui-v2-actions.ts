import type {V2Context, CommandEntry} from './tui-v2-context.ts';
import {GOAL_COMMAND_DESCRIPTION} from './plugin-v2-command-output.ts';
import {PRODUCT_DISPLAY_NAME} from './tui-components.ts';
import {
  createDegradedModeDetector,
  createGoalWatchdogs,
  isMutatingGoalCommand,
  outcomeNeutralLabel,
} from './tui-action-labels.ts';

function goalCommandName(entries?: readonly CommandEntry[]): string | null {
  const matches = entries?.filter(
    entry =>
      entry?.description === GOAL_COMMAND_DESCRIPTION && entry.name?.trim(),
  );
  return matches?.length === 1 ? matches[0].name : null;
}

export function createV2Actions(
  context: V2Context,
  feedback?: (message: string) => boolean,
) {
  const locationFor = (sessionID: string | null) => {
    const target = sessionID
      ? context.data.session?.get(sessionID)?.location
      : undefined;
    return target?.directory
      ? {directory: target.directory, workspaceID: target.workspaceID}
      : context.location;
  };
  let disposed = false;
  const degraded = createDegradedModeDetector();
  const watchdogs = createGoalWatchdogs('v2', message => {
    context.ui.toast.show({
      variant: 'warning',
      title: PRODUCT_DISPLAY_NAME,
      message: degraded.checkDispatch() ?? message,
      duration: 8000,
    });
  });

  // Only concurrent requests to create the same Home session may share it.
  // New Session returns to Home in the same directory, with no prior target.
  const creating = new Map<string, Promise<string | null>>();
  const warn = (message = 'Open a session before controlling a goal.') => {
    if (feedback?.(message)) return;
    context.ui.toast.show({
      variant: 'warning',
      title: PRODUCT_DISPLAY_NAME,
      message,
    });
  };

  const createSession = async (
    directory: string,
    workspaceID?: string,
  ): Promise<string | null> => {
    const selection = context.ui.model?.current();
    const model = selection && {
      id: selection.modelID,
      providerID: selection.providerID,
      ...(selection.variant ? {variant: selection.variant} : {}),
    };
    const key = JSON.stringify([directory, workspaceID, model]);
    const pending = creating.get(key);
    if (pending) return pending;

    const promise = (async (): Promise<string | null> => {
      try {
        const created = await context.client.session.create({
          location: {directory, ...(workspaceID ? {workspaceID} : {})},
          ...(model ? {model} : {}),
        });
        const sessionID = (created as {id?: string})?.id;
        if (disposed) return null;
        if (!sessionID)
          throw new Error('session.create returned no session id');

        if (
          context.ui.router.current().type !== 'home' ||
          context.location?.directory !== directory ||
          context.location?.workspaceID !== workspaceID
        )
          throw new Error(
            'The open workspace or session changed. Start the goal again.',
          );

        // tabs.open adds a background tab. Only focus selects its route.
        const tabs = context.ui.tabs;
        if (
          !tabs?.enabled?.() ||
          !tabs.open(sessionID) ||
          !tabs.focus?.(sessionID)
        )
          context.ui.router.navigate({type: 'session', sessionID});
        return sessionID;
      } catch (error) {
        context.ui.toast.show({
          variant: 'error',
          title: PRODUCT_DISPLAY_NAME,
          message: `Could not open a session: ${error instanceof Error ? error.message : String(error)}`,
        });
        return null;
      }
    })();

    creating.set(key, promise);
    try {
      return await promise;
    } finally {
      creating.delete(key);
    }
  };

  async function send(command: string, sessionID: string | null) {
    if (disposed) return;
    if (!sessionID) {
      warn();
      return;
    }
    const {client} = context;
    try {
      if (typeof client.command?.list === 'function') {
        // Earlier 2.x hosts expose workspaceID on the location. Their
        // command query names it workspace, while creation uses workspaceID.
        const location = locationFor(sessionID);
        const workspace = location?.workspaceID;
        const catalog = await client.command.list(
          location?.directory
            ? {
                location: {
                  directory: location.directory,
                  ...(workspace ? {workspace} : {}),
                },
              }
            : undefined,
        );
        if (disposed) return;
        const name = goalCommandName(catalog?.data);
        if (!name) {
          throw new Error(
            'Cannot identify the Fixate command for this workspace. Check the server plugin and command configuration.',
          );
        }
        // The 2.0 client serializes command and later versions serialize name.
        // Each client builds its own request body. Never retry an uncertain POST.
        await client.session.command({
          sessionID,
          name,
          command: name,
          text: command,
        });
        return;
      }

      // Hosts without a command catalog may expose only a template. Keep the
      // tool path there, without invoking an unknown command named "goal".
      if (isMutatingGoalCommand(command)) watchdogs.arm(sessionID, command);
      const directive =
        `[${PRODUCT_DISPLAY_NAME}] Execute the following goal command by calling the ` +
        '`goal-command` tool exactly once, passing its `subcommand` parameter ' +
        `verbatim as the single argument:\n\n${command}\n\n` +
        'Do not ask for confirmation, do not summarize or describe the action, ' +
        'and do not perform any other work. Call the tool now and reply with ' +
        'only its returned output.';
      await context.client.session.synthetic({
        sessionID,
        text: directive,
        description: `${PRODUCT_DISPLAY_NAME}: ${command}`,
      });

      if (!disposed)
        context.ui.toast.show({
          variant: 'info',
          title: PRODUCT_DISPLAY_NAME,
          message: outcomeNeutralLabel(command),
        });
    } catch (error) {
      watchdogs.cancel(sessionID, command);
      if (disposed) return;
      const message = `Command failed: ${error instanceof Error ? error.message : String(error)}`;
      if (feedback?.(message)) return;
      context.ui.toast.show({
        variant: 'error',
        title: PRODUCT_DISPLAY_NAME,
        message,
      });
    }
  }

  return {
    send,
    warn,
    // Render from the TUI's reactive catalog. Dispatch still fetches
    // the current server catalog before sending any command.
    commandName(sessionID: string | null): string | null {
      return goalCommandName(
        context.data.location?.command?.list?.(locationFor(sessionID)),
      );
    },
    start(target: string | null) {
      const location = context.location;
      return async (command: string) => {
        if (disposed) return;
        if (target) return send(command, target);
        if (
          !location?.directory ||
          context.ui.router.current().type !== 'home' ||
          location.directory !== context.location?.directory ||
          location.workspaceID !== context.location?.workspaceID
        ) {
          warn();
          return;
        }
        const sessionID = await createSession(
          location.directory,
          location.workspaceID,
        );
        if (sessionID) await send(command, sessionID);
      };
    },
    confirm(sessionID: string) {
      degraded.noteSurfaceAlive();
      watchdogs.disarmSession(sessionID);
    },
    dispose() {
      disposed = true;
      watchdogs.dispose();
    },
  };
}
