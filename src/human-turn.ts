import {
  assistantTurnKey,
  findLatestAssistantMessage,
  getMessageID,
  getTextFromParts,
  hostReportsCompletion,
  messageCreatedAt,
  messageIsSettled,
} from './message-helpers.ts';
import {GOAL_TUI_METADATA_KEY} from './tui-state.ts';

/** A human input is a control boundary even before the host saves its message. */
export interface HumanTurn {
  stopReason: 'explicit pause' | 'user intervention';
  text?: string;
  messageID?: string;
  receivedAt?: number;
  eventCreatedAt?: number;
  previousAssistantID?: string;
  pending?: boolean;
  answeredBy?: string;
  /** Pending steers shadowed by a later, still cancellable inbox item. */
  earlier?: HumanTurn[];
}

interface HumanTurnRuntime {
  userInterventions: Map<string, HumanTurn>;
  steeredInputMessageIDs?: Map<string, Set<string>>;
  sessionGoals?: Map<string, Array<{state: {lastAssistantMessageID?: string}}>>;
}

export interface HumanMessage {
  id: string;
  text: string;
  createdAt: number | null;
}

/** File and agent expansion on 1.x can add synthetic text to a human turn.
 * Never interpret the contents of a file as the user's instruction. */
export function humanText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return getTextFromParts(
    parts.filter(
      part =>
        part &&
        !part.synthetic &&
        !part.ignored &&
        !part.metadata?.[GOAL_TUI_METADATA_KEY],
    ),
  );
}

/** Shared reader for genuine user messages in both host history shapes. */
export function readHumanMessage(message: unknown): HumanMessage | null {
  if (!message || typeof message !== 'object') return null;
  const msg = message as {
    role?: string;
    parts?: unknown[];
    synthetic?: boolean;
    metadata?: Record<string, unknown>;
    info?: {
      role?: string;
      parts?: unknown[];
      synthetic?: boolean;
      metadata?: Record<string, unknown>;
    };
  };
  if ((msg.info?.role ?? msg.role) !== 'user') return null;
  const parts = msg.parts ?? msg.info?.parts ?? [];
  if (
    msg.synthetic === true ||
    msg.info?.synthetic === true ||
    msg.metadata?.[GOAL_TUI_METADATA_KEY] ||
    msg.info?.metadata?.[GOAL_TUI_METADATA_KEY]
  )
    return null;
  const text = humanText(parts);
  return text
    ? {id: getMessageID(message), text, createdAt: messageCreatedAt(message)}
    : null;
}

/** Record before any await; replacing the object invalidates older admissions. */
export function recordHumanTurn(
  runtime: HumanTurnRuntime | undefined,
  sessionID: string,
  input: {
    text: string;
    messageID?: string;
    explicitStop: boolean;
    eventCreatedAt?: number;
  },
): HumanTurn {
  const previousAssistantID = runtime?.sessionGoals
    ?.get(sessionID)
    ?.map(machine => machine.state.lastAssistantMessageID)
    .find(Boolean);
  const turn: HumanTurn = {
    stopReason: input.explicitStop ? 'explicit pause' : 'user intervention',
    text: input.text,
    messageID: input.messageID || undefined,
    receivedAt: Date.now(),
    eventCreatedAt: input.eventCreatedAt,
    previousAssistantID,
    pending: !input.explicitStop,
  };
  const previous = runtime?.userInterventions.get(sessionID);
  if (
    previous?.eventCreatedAt !== undefined &&
    input.eventCreatedAt !== undefined &&
    input.eventCreatedAt < previous.eventCreatedAt
  )
    return previous;
  const steered = runtime?.steeredInputMessageIDs?.get(sessionID);
  if (
    turn.pending &&
    turn.messageID &&
    steered?.has(turn.messageID) &&
    previous?.pending
  ) {
    const {earlier = [], ...last} = previous;
    turn.earlier = [...earlier, last].filter(
      item =>
        item.messageID &&
        item.messageID !== turn.messageID &&
        steered.has(item.messageID),
    );
  }
  runtime?.userInterventions.set(sessionID, turn);
  return turn;
}

/** A cancelled or demoted steer will not receive an answer. Keep the
 * intervention boundary so a pre-input admission cannot become valid again. */
export function retirePendingSteer(
  runtime: HumanTurnRuntime | undefined,
  sessionID: string,
  inputID: string,
): HumanTurn | undefined {
  const turn = runtime?.userInterventions.get(sessionID);
  if (!runtime || !inputID || !turn?.pending) return;
  if (turn.messageID !== inputID) {
    const index =
      turn.earlier?.findIndex(item => item.messageID === inputID) ?? -1;
    return index < 0 ? undefined : turn.earlier?.splice(index, 1)[0];
  }
  const previous = turn.earlier?.pop();
  if (previous)
    runtime.userInterventions.set(sessionID, {
      ...previous,
      earlier: turn.earlier,
    });
  else turn.pending = false;
  return turn;
}

/**
 * Host input can arrive while a later command waits for its mutation lock.
 * After activation, use the same boundary as the locked input guard. Preserve
 * the actual object identity for all subsequent admission checks.
 */
export function activationBaseline(
  observed: HumanTurn | undefined,
  current: HumanTurn | undefined,
  startedAt: number,
): HumanTurn | undefined {
  return current?.eventCreatedAt !== undefined &&
    current.eventCreatedAt < startedAt
    ? current
    : observed;
}

export function humanTurnPending(
  runtime: HumanTurnRuntime | undefined,
  sessionID: string,
): boolean {
  return runtime?.userInterventions.get(sessionID)?.pending === true;
}

/**
 * Resolve a handoff from a chronological transcript. A changed assistant ID
 * alone does not suffice: it may be an older turn the plugin had not observed
 * when chat.message ran. A known input ID requires that exact input or parent
 * relation: a later timestamp can still belong to the interrupted older turn.
 * Hosts without input IDs can use a visible matching input and a newer answer.
 * Keep the answer key after resolution so every goal, and duplicate idle reads,
 * classify the same human response without spending continuation stall counts.
 */
export function observeHumanTurn(
  runtime: HumanTurnRuntime | undefined,
  sessionID: string,
  messages: unknown[],
): {pending: boolean; reply: boolean} {
  const turn = runtime?.userInterventions.get(sessionID);
  const assistant = findLatestAssistantMessage(messages);
  const answerKey = assistantTurnKey(assistant);
  if (!turn?.pending)
    return {
      pending: false,
      reply: Boolean(answerKey && turn?.answeredBy === answerKey),
    };
  if (!assistant || !answerKey) return {pending: true, reply: false};
  if (hostReportsCompletion(messages) && !messageIsSettled(assistant))
    return {pending: true, reply: false};

  const assistantIndex = messages.indexOf(assistant);
  let inputIndex = -1;
  if (turn.messageID) {
    inputIndex = messages.findIndex(message => {
      const human = readHumanMessage(message);
      return human?.id === turn.messageID;
    });
  }
  if (!turn.messageID && turn.text) {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (readHumanMessage(messages[index])?.text === turn.text) {
        inputIndex = index;
        break;
      }
    }
  }
  const assistantTime = messageCreatedAt(assistant);
  const assistantInfo = assistant as {
    parentID?: string;
    info?: {parentID?: string};
  };
  const parentMatches = Boolean(
    turn.messageID &&
    (assistantInfo.info?.parentID ?? assistantInfo.parentID) === turn.messageID,
  );
  // Exact IDs also handle an event delivered after its response was generated.
  // Text-only fallback must not acknowledge an old copy of the same sentence.
  const notOldAnswer =
    answerKey !== turn.previousAssistantID &&
    ((!turn.messageID && assistantTime === null) ||
      turn.receivedAt === undefined ||
      (assistantTime !== null && assistantTime >= turn.receivedAt));
  const answered =
    parentMatches ||
    (inputIndex >= 0 &&
      assistantIndex > inputIndex &&
      (Boolean(turn.messageID) || notOldAnswer));
  if (!answered) return {pending: true, reply: false};
  turn.pending = false;
  delete turn.earlier;
  turn.answeredBy = answerKey;
  return {pending: false, reply: true};
}
