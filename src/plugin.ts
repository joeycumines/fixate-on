/**
 * Bundle entry point and v1 compatibility shim.
 *
 * Re-exports the v2 default plugin shape alongside the v1 factory and types.
 * `default` must remain the v2 shape because external loaders and scripts
 * hardcode this export path.
 */

import GoalsPluginV2Default from './plugin-v2.ts';
import {GoalsPlugin as createGoalsRuntime} from './plugin-runtime.ts';
import {readHumanMessage} from './human-turn.ts';
import {createOpenCodeSessionApi} from './session-api.ts';
import type {RuntimeState} from './session-runtime.ts';
import type {GoalStateMachine} from './state-machine.ts';

type Hooks = Awaited<ReturnType<typeof createGoalsRuntime>>;
type HostEvent = Parameters<NonNullable<Hooks['event']>>[0];

function isIdleStatus(response: unknown, sessionID: string): boolean {
  if (!response || typeof response !== 'object') return false;
  if ('error' in response && response.error != null) return false;
  const statuses = 'data' in response ? response.data : response;
  if (
    !statuses ||
    typeof statuses !== 'object' ||
    Array.isArray(statuses) ||
    (Object.getPrototypeOf(statuses) !== Object.prototype &&
      Object.getPrototypeOf(statuses) !== null)
  )
    return false;
  // v1 removes idle sessions from the map. Only a well-formed map makes an
  // absent key meaningful.
  return Object.entries(statuses).every(
    ([id, status]) =>
      status &&
      typeof status === 'object' &&
      !Array.isArray(status) &&
      Object.hasOwn(status, 'type') &&
      'type' in status &&
      (status.type === 'idle' ||
        (id !== sessionID &&
          (status.type === 'busy' || status.type === 'retry'))),
  );
}

/** v1 publishes status before updating its map and does not await event handlers. */
export async function GoalsPlugin(
  ...args: Parameters<typeof createGoalsRuntime>
) {
  const hooks = await createGoalsRuntime(...args);
  const {runtime} = hooks as Hooks & {runtime: RuntimeState};
  const {session} = (args[0]?.client ?? {}) as {
    session?: {status?: () => Promise<unknown>; get?: unknown};
  };
  const activity = new Map<string, {busy: boolean}>();
  // 1.x reports context overflow *before* attempting compaction, and a
  // missing attachment *before* delivering the rest of the human message.
  // Idle without recovery is terminal, including a failed summary request.
  const pending = new Map<
    string,
    {
      kind: 'ContextOverflowError' | 'UnknownError';
      targets: Map<GoalStateMachine, number>;
    }
  >();
  function settleError(sessionID: string) {
    const error = pending.get(sessionID);
    if (!error) return;
    pending.delete(sessionID);
    return hooks.event?.(
      {type: 'session.error', sessionID},
      undefined,
      machine => error.targets.get(machine) === machine.currentControlEpoch,
    );
  }
  function permission(sessionID: string) {
    const observed = activity.get(sessionID) ?? {busy: false};
    activity.set(sessionID, observed);
    return () =>
      !observed.busy &&
      activity.get(sessionID) === observed &&
      !runtime.disposed &&
      runtime.canDriveSession?.(sessionID) !== false;
  }
  runtime.observeKickoffIdle = permission;
  const clear = runtime.clearSessionIdleTracking;
  runtime.clearSessionIdleTracking = sessionID => {
    activity.delete(sessionID);
    pending.delete(sessionID);
    clear?.(sessionID);
  };
  if (typeof session?.status === 'function') {
    const read = session.status.bind(session);
    const api =
      typeof session.get === 'function'
        ? createOpenCodeSessionApi(args[0]?.client, {
            preferredShape: args[1]?.sdkShape === 'flat' ? 'flat' : 'legacy',
          })
        : undefined;
    runtime.prepareSessionIdle = async sessionID => {
      const current = permission(sessionID);
      if (!current()) return;
      try {
        if (isIdleStatus(await read(), sessionID) && current()) {
          if (pending.has(sessionID)) {
            await settleError(sessionID);
            return;
          }
          // Any prompt makes the host delete undone messages. Only the user
          // can decide that, by sending input or running a command.
          const info = (await api?.get(sessionID)) as
            {revert?: unknown} | null | undefined;
          if (info?.revert == null && current()) return current;
        }
      } catch {
        // A failed probe grants no permission. The next tick can retry.
      }
      return;
    };
  }
  return {
    ...hooks,
    'chat.message': async (
      ...params: Parameters<NonNullable<Hooks['chat.message']>>
    ) => {
      const [input, output] = params;
      if (
        pending.get(input?.sessionID)?.kind === 'UnknownError' &&
        Array.isArray(output?.parts) &&
        output.parts.some(
          part => (part as {synthetic?: boolean} | null)?.synthetic === true,
        )
      )
        pending.delete(input.sessionID);
      // Home may become ready before the composer's command cache. In
      // that window 1.x delivers Add and Start Sequence as plain text.
      // Preserve the host's resolved part IDs and any editor context.
      if (
        input?.sessionID &&
        output?.message?.role === 'user' &&
        Array.isArray(output.parts) &&
        !runtime.sessionGoals.get(input.sessionID)?.length &&
        !runtime.pendingReplacements.has(input.sessionID) &&
        runtime.canDriveSession?.(input.sessionID) !== false &&
        runtime.executeSlashCommand
      ) {
        const part = output.parts.at(-1) as
          {type?: string; text?: string} | undefined;
        const match =
          part?.type === 'text' && typeof part.text === 'string'
            ? /^\/(\S+) ((?:add|sequence) [\s\S]+)$/.exec(part.text)
            : null;
        if (
          match &&
          part &&
          readHumanMessage({info: output.message, parts: output.parts})
            ?.text === part.text &&
          output.parts
            .slice(0, -1)
            .every(p => (p as {synthetic?: boolean} | null)?.synthetic)
        ) {
          const result = await runtime.executeSlashCommand({
            sessionID: input.sessionID,
            command: match[1],
            arguments: match[2],
          });
          if (result.handled && result.rendered) part.text = result.rendered;
        }
      }
      await hooks['chat.message']?.(...params);
    },
    'chat.params': async (
      input: Parameters<NonNullable<Hooks['chat.params']>>[0],
    ) => {
      if (input?.sessionID && activity.has(input.sessionID))
        activity.set(input.sessionID, {
          busy: activity.get(input.sessionID)!.busy,
        });
      await hooks['chat.params']?.(input);
    },
    event: async (input: HostEvent | {event: HostEvent}) => {
      if (!input || typeof input !== 'object') return;
      const event = 'event' in input ? input.event : input;
      if (!event || typeof event.type !== 'string') return;
      const id = event.sessionID ?? event.properties?.sessionID;
      let guard: (() => boolean) | undefined;
      if (
        typeof id === 'string' &&
        id &&
        !runtime.disposed &&
        runtime.canDriveSession?.(id) !== false
      ) {
        const status =
          event.type === 'session.status'
            ? (event.properties?.status as {type?: unknown})?.type
            : undefined;
        if (event.type === 'session.error') {
          const kind = (event.properties?.error as {name?: unknown})?.name;
          const machines = runtime.sessionGoals.get(id);
          pending.delete(id);
          if (machines?.length) {
            activity.set(id, {busy: activity.get(id)?.busy ?? false});
            if (kind === 'ContextOverflowError' || kind === 'UnknownError') {
              pending.set(id, {
                kind,
                targets: new Map(machines.map(m => [m, m.currentControlEpoch])),
              });
              return;
            }
          }
        } else if (
          event.type === 'session.compacted' &&
          pending.get(id)?.kind === 'ContextOverflowError'
        ) {
          pending.delete(id);
        } else if (status === 'busy' || status === 'retry') {
          activity.set(id, {busy: true});
        } else if (event.type === 'session.idle' || status === 'idle') {
          // A status-idle / idle pair describes one observation.
          if (activity.get(id)?.busy) activity.delete(id);
          if (pending.has(id)) return settleError(id);
          if (runtime.sessionGoals.has(id) || activity.has(id))
            guard = permission(id);
        } else if (
          event.type === 'session.updated' &&
          activity.has(id) &&
          (event.properties?.info as {revert?: unknown} | undefined)?.revert !=
            null
        ) {
          // An undo can arrive while a continuation waits out its delay.
          activity.set(id, {busy: activity.get(id)!.busy});
        } else if (event.type === 'session.deleted') {
          activity.delete(id);
          pending.delete(id);
        }
      }
      await hooks.event?.(event, guard);
    },
  };
}

// Dual-host bundle entry: satisfies opencode2 ({ id, setup }) and OpenCode 1.x (default.server).
const entry = {
  ...GoalsPluginV2Default,
  server: GoalsPlugin,
};
export default entry;

export {DEFAULT_GOAL_OPTIONS} from './plugin-runtime.ts';
export type {PluginOptions, DefaultGoalOptions} from './plugin-runtime.ts';
