/**
 * Native command admission across the host's asynchronous prompt preparation.
 * v2.2.7's Promise adapter cannot cancel file/skill materialization and exposes
 * no inbox removal method. Persist unconfirmed input IDs before invoking it;
 * model hooks prevent a late, cancelled input reaching a model.
 *
 * Only a recorded, unconfirmed ID withholds an input. Missing or unreadable
 * records say nothing about a session's history, so they never block its
 * messages, compaction or new goals.
 */

import {createHmac, randomBytes, randomInt} from 'node:crypto';
import {
  describeKickoffText,
  removeKickoffTexts,
  type KickoffInputText,
} from './kickoff-input-text.ts';
import type {RuntimeState} from './session-runtime.ts';
import type {
  V2SessionContext,
  V2SessionDomain,
  V2SessionTitleContext,
} from './plugin-v2-helpers.ts';
import {
  dispatchV2Kickoff,
  KickoffConfirmationError,
} from './plugin-v2-command.ts';

/** Bounds the saved guards. The oldest, least likely to matter, go first. */
export const MAX_UNCONFIRMED_KICKOFF_INPUTS = 1024;

let lastInputTimestamp = 0;
let inputCounter = 0;

/**
 * Rejection-sampled uniform characters from a cryptographically secure
 * source. `randomInt` consumes a rejection-sampled, uniformly distributed
 * integer rather than a biased `byte % alphabet.length` reduction, so every
 * alphabet symbol is equiprobable (CodeQL js/biased-cryptographic-random).
 */
function createUnbiasedEntropy(alphabet: string, length: number): string {
  let entropy = '';
  for (let index = 0; index < length; index++)
    entropy += alphabet[randomInt(alphabet.length)];
  return entropy;
}

/** Same prefix layout as v2.2.7 schema/identifier.ts for host-ID ordering. */
export function createV2KickoffInputID(timestamp = Date.now()): string {
  if (timestamp !== lastInputTimestamp) {
    lastInputTimestamp = timestamp;
    inputCounter = 0;
  }
  const packed =
    (BigInt(timestamp) * 0x1000n + BigInt(++inputCounter)) & 0xffffffffffffn;
  const alphabet =
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const entropy = createUnbiasedEntropy(alphabet, 14);
  return `msg_${packed.toString(16).padStart(12, '0')}${entropy}`;
}

export type V2KickoffDispatch = Parameters<
  typeof dispatchV2Kickoff
>[0]['dispatch'];
export type GuardedV2KickoffDispatch = (
  sessionID: string,
  dispatch: V2KickoffDispatch,
  assertActive: () => void,
  assertIdle?: () => void,
) => Promise<void>;

export async function registerV2KickoffAdmission(args: {
  session: V2SessionDomain;
  runtime: RuntimeState;
  selectAgent?: (sessionID: string, agent: string) => Promise<void>;
  recordKickoffText?: (sessionID: string, text: string) => void;
}): Promise<{
  dispatch: GuardedV2KickoffDispatch;
  dispose: () => Promise<void>;
}> {
  const {session, runtime} = args;
  const unsupported = () =>
    new Error(
      'This host does not expose every hook required for native goal kickoff admission. Use a supported host before starting or resuming a goal through this command.',
    );
  if (
    typeof session.hook !== 'function' ||
    typeof session.context !== 'function'
  ) {
    // No protected input can be introduced through this adapter. In particular,
    // do not install an unusable history-reading hook on older hosts and thereby
    // break their ordinary, unrelated user prompts.
    return {
      dispatch: async () => {
        throw unsupported();
      },
      dispose: async () => {},
    };
  }
  const authorizations = new Map<
    string,
    {
      sessionID: string;
      assertActive: () => void;
      ready: Promise<void>;
      confirmed: boolean;
    }
  >();
  let disposed = false;
  // The host converts thrown hook errors to {type: 'unknown', message}. Bind
  // that surviving message to this instance and session, without suppressing
  // unrelated provider failures or retaining an unbounded set of error IDs.
  const cancellationKey = randomBytes(32);
  const cancellationMessage = (sessionID: string) =>
    `Cancelled goal kickoff cannot start a model request. [fixate-on:${createHmac(
      'sha256',
      cancellationKey,
    )
      .update(sessionID)
      .digest('hex')}]`;
  runtime.isKickoffCancellationError = (sessionID, error) => {
    if (!error || typeof error !== 'object') return false;
    const failure = error as {type?: unknown; message?: unknown};
    return (
      failure.type === 'unknown' &&
      failure.message === cancellationMessage(sessionID)
    );
  };
  const readHistory = async (sessionID: string): Promise<unknown[]> => {
    if (typeof session.context !== 'function')
      throw new Error(
        'Host history is unavailable for checking unconfirmed goal inputs.',
      );
    const raw = await session.context({sessionID});
    const data =
      raw && typeof raw === 'object' && 'data' in raw
        ? (raw as {data: unknown}).data
        : raw;
    if (!Array.isArray(data))
      throw new Error(
        'Host history did not return messages for kickoff admission.',
      );
    return data;
  };
  const isUnconfirmed = (id: string): boolean =>
    [...runtime.unconfirmedKickoffInputs.values()].some(ids => ids.has(id));
  const authorized = (sessionID: string, id: string): boolean => {
    const permission = authorizations.get(id);
    if (disposed || !permission || permission.sessionID !== sessionID)
      return false;
    if (permission.confirmed) return true;
    try {
      permission.assertActive();
      return true;
    } catch {
      return false;
    }
  };
  const guardContext = async (
    input: Pick<V2SessionContext, 'sessionID' | 'messages'>,
    history?: unknown[],
    compacting = false,
  ): Promise<void> => {
    const originals = new Map<string, {inputID: string; sessionID: string}>();
    const checkpoints = new Set<unknown>();
    // Provenance only maps copied messages to their guards. Failing to read it
    // must not reject the user's request; direct message IDs still match.
    const data =
      history ?? (await readHistory(input.sessionID).catch(() => []));
    {
      // Forks mint fresh message IDs but preserve the message metadata. Resolve
      // their immutable admission provenance from raw history, which the host
      // strips when lowering messages for model context.
      for (const value of data) {
        if (!value || typeof value !== 'object') continue;
        const row = value as {
          id?: unknown;
          type?: unknown;
          metadata?: Record<string, unknown>;
        };
        // The host gives a checkpoint to the model as a user message.
        if (row.type === 'compaction') checkpoints.add(row.id);
        const provenance = row.metadata?.fixateOnKickoffInput as
          {inputID?: unknown; sessionID?: unknown} | undefined;
        if (
          typeof row.id === 'string' &&
          typeof provenance?.inputID === 'string' &&
          typeof provenance.sessionID === 'string'
        )
          originals.set(row.id, {
            inputID: provenance.inputID,
            sessionID: provenance.sessionID,
          });
      }
    }
    // v2 prompt/synthetic return admission receipts after waking a separate
    // execution fiber. Its context hook can therefore await this receipt without
    // blocking admission. No model consumes the inputs before local durability.
    for (const message of input.messages) {
      if (!message || typeof message !== 'object') continue;
      const id = (message as {id?: unknown}).id;
      if (typeof id !== 'string') continue;
      const original = originals.get(id)?.inputID ?? id;
      const permission = authorizations.get(original);
      if (
        permission?.sessionID === input.sessionID &&
        authorized(input.sessionID, original)
      )
        await permission.ready;
    }
    const foreign = new Map<string, ReadonlySet<string>>();
    for (const origin of new Set(
      [...originals.values()].map(p => p.sessionID),
    )) {
      if (runtime.ownsKickoffInputHistory?.(origin) === true) continue;
      // A foreign input may become confirmed while the current input awaits
      // its own receipt. Read after those barriers, so accepted parent context
      // is not silently discarded using an earlier unconfirmed snapshot.
      try {
        const unconfirmed = await runtime.readKickoffInputHistory?.(origin);
        if (unconfirmed) foreign.set(origin, unconfirmed);
      } catch {
        // Use the guards already held in memory.
      }
    }
    {
      // A fork's checkpoint can hold its parent's inputs, so check every guard.
      const texts: KickoffInputText[] = [];
      for (const guards of runtime.unconfirmedKickoffInputs.values())
        for (const [id, text] of guards)
          if (text && !authorized(input.sessionID, id)) texts.push(text);
      // Host history can be unreadable or hold a different checkpoint, so
      // recognize the one in this request by its own text.
      const clean = (text: string) =>
        text.startsWith('<conversation-checkpoint>')
          ? removeKickoffTexts(text, texts)
          : text;
      if (texts.length > 0)
        input.messages = input.messages.map(message => {
          const row = message as {role?: unknown; content?: unknown} | null;
          if (row?.role !== 'user') return message;
          const {content} = row;
          if (typeof content === 'string')
            return {...row, content: clean(content)};
          if (!Array.isArray(content)) return message;
          return {
            ...row,
            content: content.map(part =>
              part?.type === 'text' && typeof part.text === 'string'
                ? {...part, text: clean(part.text)}
                : part,
            ),
          };
        });
    }
    const lastAssistant = input.messages.findLastIndex(
      message =>
        message &&
        typeof message === 'object' &&
        (message as {role?: unknown}).role === 'assistant',
    );
    let suppressedInput = false;
    let acceptedInput = false;
    input.messages = input.messages.filter((message, index) => {
      if (!message || typeof message !== 'object') return true;
      const row = message as {id?: unknown; role?: unknown};
      const provenance =
        typeof row.id === 'string' ? originals.get(row.id) : undefined;
      const id =
        provenance?.inputID ?? (typeof row.id === 'string' ? row.id : '');
      const refreshed = provenance
        ? foreign.get(provenance.sessionID)
        : undefined;
      const guarded =
        (refreshed ? refreshed.has(id) : isUnconfirmed(id)) ||
        authorizations.has(id);
      const suppressed = guarded && !authorized(input.sessionID, id);
      if (
        row.role === 'user' &&
        index > lastAssistant &&
        !checkpoints.has(row.id)
      ) {
        if (suppressed) suppressedInput = true;
        else acceptedInput = true;
      }
      return !suppressed;
    });
    // Other input in the current model cycle still runs, whether it arrived
    // before or after the cancelled kickoff. Historical input before the last
    // assistant cannot independently restart a cancelled request. Compaction
    // is never started by a kickoff, so it proceeds without the withheld input.
    if (suppressedInput && !acceptedInput && !compacting)
      throw new Error(cancellationMessage(input.sessionID));
  };
  const guardTitle = async (input: V2SessionTitleContext): Promise<void> => {
    const history = await readHistory(input.sessionID).catch(() => null);
    if (!history) {
      // The host's title prompt has no message IDs to check on its own.
      if (runtime.unconfirmedKickoffInputs.get(input.sessionID)?.size)
        input.result = 'Goal';
      return;
    }
    const safe = {
      sessionID: input.sessionID,
      messages: history.flatMap(value => {
        if (!value || typeof value !== 'object') return [];
        const row = value as {
          id?: unknown;
          type?: unknown;
          text?: unknown;
          content?: Array<{type?: unknown; text?: unknown}>;
        };
        const role = row.type === 'assistant' ? 'assistant' : 'user';
        const text =
          row.type === 'assistant'
            ? (row.content ?? [])
                .flatMap(part =>
                  part.type === 'text' && typeof part.text === 'string'
                    ? [part.text]
                    : [],
                )
                .join('\n')
            : (row.type === 'user' || row.type === 'synthetic') &&
                typeof row.text === 'string'
              ? row.text
              : '';
        return text ? [{id: row.id, role, text}] : [];
      }),
    };
    try {
      await guardContext(safe, history);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === cancellationMessage(input.sessionID)
      ) {
        input.result = 'Goal';
        return;
      }
      throw error;
    }
    const text = safe.messages
      .map(message => `${message.role}: ${message.text}`)
      .join('\n\n')
      .slice(-8000);
    if (!text.trim()) {
      input.result = 'Goal';
      return;
    }
    // v2 title prompts have no source IDs, and their first-user query reaches
    // behind compaction. Rebuild from admissible current history instead of
    // trusting that opaque concatenation or removing text by substring.
    input.messages = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Here is the conversation to name:\n\n${text}\n\nReply with only the title.`,
          },
        ],
      },
    ];
  };
  const registrations: Array<{dispose: () => Promise<void>}> = [];
  let unavailable = false;
  {
    // Older hosts reject some hook names. Keep the hooks they support and the
    // ordinary plugin surfaces available, but never introduce new native inputs
    // unless every model path can enforce their admission requirement.
    for (const name of ['context', 'compaction', 'generate'] as const) {
      try {
        registrations.push(
          await session.hook(name, input =>
            guardContext(input, undefined, name === 'compaction'),
          ),
        );
      } catch {
        unavailable = true;
      }
    }
    try {
      registrations.push(await session.hook('title', guardTitle));
    } catch {
      unavailable = true;
    }
    try {
      registrations.push(
        await session.hook('prompt', input => {
          if (
            isUnconfirmed(input.messageID) &&
            !authorized(input.sessionID, input.messageID)
          )
            throw new Error(
              'Goal changed before the host prepared its kickoff.',
            );
        }),
      );
    } catch {
      unavailable = true;
    }
  }

  const dispatch: GuardedV2KickoffDispatch = async (
    sessionID,
    original,
    assertActive,
    assertIdle,
  ) => {
    if (unavailable) throw unsupported();
    const invoke = async (
      method: 'prompt' | 'synthetic',
      payload: Record<string, unknown>,
    ) => {
      assertActive();
      if (disposed)
        throw new Error('Goal plugin was disposed before kickoff admission.');
      if (!runtime.persistKickoffInput || !runtime.confirmKickoffInput)
        throw new Error('Kickoff input persistence is unavailable.');
      const guards = runtime.unconfirmedKickoffInputs.get(sessionID);
      while (guards && guards.size >= MAX_UNCONFIRMED_KICKOFF_INPUTS)
        guards.delete(guards.keys().next().value!);
      const id = createV2KickoffInputID();
      let release!: () => void;
      const permission = {
        sessionID,
        assertActive,
        confirmed: false,
        ready: new Promise<void>(resolve => {
          release = resolve;
        }),
      };
      authorizations.set(id, permission);
      let hostInvoked = false;
      try {
        const text =
          typeof payload.text === 'string' && payload.text
            ? describeKickoffText(payload.text)
            : undefined;
        if (!(await runtime.persistKickoffInput(sessionID, id, true, text)))
          throw new Error(
            'NOT SAVED — kickoff input guard could not be saved; no prompt was sent.',
          );
        assertActive();
        // The host can start work synchronously on this input. Keep checking
        // command ownership after sending, but only require idle before it.
        assertIdle?.();
        hostInvoked = true;
        const result = await session[method]({
          ...payload,
          id,
          metadata: {
            ...(payload.metadata && typeof payload.metadata === 'object'
              ? payload.metadata
              : {}),
            fixateOnKickoffInput: {sessionID, inputID: id},
          },
        });
        // Apply the same error-envelope check as the regular dispatch helper.
        // Do not acknowledge an SDK response that merely resolved its promise.
        if (
          result &&
          typeof result === 'object' &&
          (result as {error?: unknown}).error != null
        )
          throw (result as {error: unknown}).error;
        assertActive();
        try {
          await runtime.confirmKickoffInput(sessionID, {
            inputID: id,
            assertActive,
            accepted: () => {
              // This callback runs with the successful atomic rename, before
              // any await. A later pause cannot retroactively cancel accepted
              // history, so no compensating write is ever necessary.
              permission.confirmed = true;
              release();
            },
          });
          if (!permission.confirmed)
            throw new Error('session persistence did not confirm admission');
        } catch (error) {
          // Once replacement won, later cleanup/transport failures cannot turn
          // it into an uncertain receipt or cause an automatic duplicate.
          if (!permission.confirmed) {
            assertActive();
            throw new KickoffConfirmationError(
              'The host accepted the kickoff, but its admission receipt could not be saved. It will not be retried automatically; resubmit the original inputs explicitly.',
              {cause: error},
            );
          }
        }
        return result;
      } catch (error) {
        if (!hostInvoked) {
          // No host operation saw this ID, so keeping it cannot prevent a replay.
          await runtime.persistKickoffInput(sessionID, id, false);
        }
        throw error;
      } finally {
        release();
        authorizations.delete(id);
      }
    };
    await dispatchV2Kickoff({
      session: {
        prompt: payload => invoke('prompt', payload),
        synthetic: payload => invoke('synthetic', payload),
        get: session.get?.bind(session),
      },
      sessionID,
      dispatch: original,
      selectAgent: args.selectAgent,
      recordKickoffText: args.recordKickoffText,
      assertActive: () => {
        assertActive();
        assertIdle?.();
      },
    });
  };
  return {
    dispatch,
    dispose: async () => {
      disposed = true;
      for (const registration of registrations.reverse())
        await registration.dispose();
    },
  };
}
