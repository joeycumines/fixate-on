/**
 * State-root discovery over the OpenCode 2.x RPC domain.
 *
 * The 2.x host loads the TUI companion automatically from a server plugin's
 * package without forwarding that plugin's options, so a `stateRoot` set only
 * in `opencode.json` never reaches the companion. The server plugin therefore
 * reports the root it actually resolved. This leaf is shared by both sides.
 */

/** Kept separate from the receipt channel so neither definition gates the other. */
export const GOAL_STATE_ROOT_RPC = {
  id: 'fixate-on-state',
  methods: {
    root: {
      input: {type: 'object', properties: {}, additionalProperties: false},
      output: {
        type: 'object',
        properties: {stateRoot: {type: 'string', minLength: 1}},
        required: ['stateRoot'],
        additionalProperties: false,
      },
    },
  },
  // Announces a (re)registration. The host's own `plugin.updated` compares its
  // public inventory, which omits options, so it stays silent when only
  // `stateRoot` changes.
  events: {
    changed: {
      schema: {
        type: 'object',
        properties: {stateRoot: {type: 'string', minLength: 1}},
        required: ['stateRoot'],
        additionalProperties: false,
      },
    },
  },
} as const;

/** The event's type on the host's event stream. */
export const GOAL_STATE_ROOT_CHANGED =
  `rpc.${GOAL_STATE_ROOT_RPC.id}.changed` as const;

export interface GoalStateRootReply {
  /** Absolute path of the state root, as resolved by the server plugin. */
  stateRoot: string;
}

export interface GoalStateRootRpcDomain {
  register(
    definition: typeof GOAL_STATE_ROOT_RPC,
    handlers: {root(input: unknown): Promise<GoalStateRootReply>},
  ): Promise<{
    events?: {
      emit(name: 'changed', data: GoalStateRootReply): Promise<void> | void;
    };
    dispose(): Promise<void> | void;
  }>;
}

/**
 * Publishes the server plugin's resolved state root. Returns a disposer.
 *
 * A host without a working RPC domain is a host whose companion falls back to
 * its own options, so registration failure never fails plugin setup.
 */
export async function registerStateRootRpc(
  rpc: GoalStateRootRpcDomain | undefined,
  stateRoot: string | undefined,
): Promise<() => Promise<void>> {
  if (!rpc || !stateRoot || stateRoot.trim().length === 0) {
    return async () => {};
  }
  let registration: Awaited<ReturnType<GoalStateRootRpcDomain['register']>>;
  try {
    registration = await rpc.register(GOAL_STATE_ROOT_RPC, {
      root: async () => ({stateRoot}),
    });
  } catch {
    return async () => {};
  }
  // Best effort: a missed announcement leaves the companion on its last answer
  // until it reconnects, and must never lose the disposer for a live registration.
  try {
    await registration.events?.emit('changed', {stateRoot});
  } catch {
    // Ignore synchronous throws or rejected promises from emit.
  }
  return async () => {
    await registration.dispose();
  };
}

/** Extracts a usable root from an RPC reply; anything else is no answer. */
export function parseStateRootReply(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const {stateRoot} = value as Partial<GoalStateRootReply>;
  return typeof stateRoot === 'string' && stateRoot.trim().length > 0
    ? stateRoot
    : undefined;
}
