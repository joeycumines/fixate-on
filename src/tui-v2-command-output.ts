/** Display server command receipts without placing work in the model inbox. */
import {
  GOAL_OUTPUT_RPC,
  parseGoalCommandOutput,
  type GoalCommandOutput,
} from './plugin-v2-command-output.ts';
import {PRODUCT_DISPLAY_NAME} from './tui-components.ts';

import {
  matchesWorkspace,
  type TuiLocation,
  type TuiLocationContext,
} from './tui-v2-location.ts';

export interface GoalOutputTuiContext {
  client: {
    rpc?: (definition: typeof GOAL_OUTPUT_RPC) => {
      latest?: (
        input: {sessionID: string},
        options?: {location: {directory: string}},
      ) => Promise<unknown>;
    };
  };
  location?: {directory: string; workspaceID?: string};
  data: TuiLocationContext['data'] & {
    on(type: string, handler: (event: unknown) => void): () => void;
  };
  ui: {
    router: {current(): {type: string; sessionID?: string}};
    toast: {
      show(input: {
        title: string;
        message: string;
        variant: 'info';
        sessionID: string;
      }): void;
    };
  };
}

interface ReceiptRecovery {
  sessionID: string;
  displayedAt: number;
}

export function wireGoalCommandOutput(
  context: GoalOutputTuiContext,
  showReceipt: (text: string) => void,
): () => void {
  if (typeof context.data?.on !== 'function') return () => {};
  const seen = new Set<string>();
  const unsubscribers: Array<() => void> = [];
  let disposed = false;
  let recovery: ReceiptRecovery | undefined;

  const display = (
    input: unknown,
    location?: TuiLocation,
  ): GoalCommandOutput | null => {
    if (disposed) return null;
    try {
      const output = parseGoalCommandOutput(input);
      if (!output || seen.has(output.id)) return null;
      const route = context.ui.router.current();
      const active =
        route.type === 'session' && route.sessionID === output.sessionID;
      if (!active && !matchesWorkspace(context, output.sessionID, location))
        return null;
      if (output.kind === 'command' && active) {
        showReceipt(output.text);
      } else {
        // A receipt may be an entire handback or diff. Keep its complete
        // contents on the passive RPC channel and out of other sessions.
        const lines = output.text.split(/\r?\n/, 4);
        const message =
          output.text.length <= 160 && lines.length <= 3
            ? output.text
            : (lines
                .find(line => line.trim())
                ?.trim()
                .slice(0, 120) || 'Goal update') + '…';
        context.ui.toast.show({
          title: active
            ? PRODUCT_DISPLAY_NAME
            : PRODUCT_DISPLAY_NAME + ' · ' + output.sessionID,
          message,
          variant: 'info',
          sessionID: output.sessionID,
        });
      }
      seen.add(output.id);
      if (seen.size > 256) seen.delete(seen.values().next().value!);
      return output;
    } catch {
      // Isolate UI errors so the host's event listener stays alive. Leave the
      // receipt unseen so a later replay can retry its display.
      return null;
    }
  };

  const recoverLatest = async () => {
    if (disposed || typeof context.client.rpc !== 'function') return;
    // Only one request owns recovery. A newer reconnect invalidates it even
    // when the user has since navigated away from a session.
    recovery = undefined;
    let request: ReceiptRecovery | undefined;
    try {
      const route = context.ui.router.current();
      if (route.type !== 'session' || !route.sessionID) return;
      const channel = context.client.rpc(GOAL_OUTPUT_RPC);
      if (typeof channel?.latest !== 'function') return;
      // Without a location the host answers for the server process's own
      // directory, whose plugin instance never saw this session.
      const sessionDirectory = context.data.session
        ?.get(route.sessionID)
        ?.location?.directory?.trim();
      const workspaceDirectory = context.location?.directory?.trim();
      const directory = sessionDirectory || workspaceDirectory || undefined;
      request = {
        sessionID: route.sessionID,
        displayedAt: Number.NEGATIVE_INFINITY,
      };
      recovery = request;
      const output = parseGoalCommandOutput(
        await channel.latest(
          {sessionID: route.sessionID},
          directory ? {location: {directory}} : undefined,
        ),
      );
      // Only an equally recent or newer displayed receipt for this session can
      // supersede the result. An old SSE frame may arrive while a newer RPC
      // response is pending; other sessions also share the same host stream.
      if (
        !disposed &&
        request === recovery &&
        output?.sessionID === route.sessionID &&
        output.timestamp > request.displayedAt
      ) {
        display(output);
      }
    } catch {
      // Older hosts may not expose latest. The live data subscription remains
      // usable even if a replay request fails while the server reconnects.
    } finally {
      if (request === recovery) recovery = undefined;
    }
  };

  try {
    // data.on is owned by the TUI's reconnecting connection. A raw RPC events.on
    // iterator ends at disconnect and is not renewed by an unchanged plugin.
    unsubscribers.push(
      context.data.on(`rpc.${GOAL_OUTPUT_RPC.id}.output`, event => {
        if (disposed) return;
        const pending = recovery;
        const envelope = event as {
          location?: TuiLocation;
          data?: unknown;
        } | null;
        const output = display(envelope?.data, envelope?.location);
        // Invalid, duplicate or unsuccessfully displayed events do not replace
        // a receipt. Capture before display, which may itself trigger reconnect.
        if (
          output &&
          pending &&
          pending === recovery &&
          pending.sessionID === output.sessionID
        )
          pending.displayedAt = Math.max(pending.displayedAt, output.timestamp);
      }),
    );
    unsubscribers.push(
      context.data.on('server.connected', () => void recoverLatest()),
    );
    void recoverLatest();
  } catch {
    // Keep any listener already acquired, and release it with the companion.
  }

  return () => {
    if (disposed) return;
    disposed = true;
    recovery = undefined;
    seen.clear();
    for (const unsubscribe of unsubscribers) {
      try {
        unsubscribe();
      } catch {
        /* best-effort unsubscribe */
      }
    }
  };
}
