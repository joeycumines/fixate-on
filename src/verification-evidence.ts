import {resolve} from 'node:path';
import type {GoalState} from './goal-types.ts';
import {messageCreatedAt} from './message-helpers.ts';

interface CommandObservation {
  command: string;
  workdir: 'default' | 'workspace' | 'other';
  timeoutMs?: number;
  background: boolean;
  exit: number | null;
  outputQuote?: {line: number; column: number; length: number};
  laterToolCalls: number;
}

interface ChoiceObservation {
  question: string;
  selected: string[];
  laterToolCalls: number;
}

interface DelegationObservation {
  child: number;
  event: 'background' | 'finished' | 'reported completion';
  continued?: boolean;
  requestedModel?: string;
  laterToolCalls: number;
}

export interface SessionEvidence {
  /** Only present for a validated pending tool request, never inferred from prose. */
  updateGoal?: {goalId: string; status: 'complete'};
  commands: CommandObservation[];
  choices: ChoiceObservation[];
  delegations: DelegationObservation[];
}

type Data = Record<string, unknown>;
function record(value: unknown): Data | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Data)
    : undefined;
}

function selectedOptions(
  input: Data,
  meta: Data,
  laterToolCalls: number,
): ChoiceObservation[] {
  const {questions} = input;
  const {answers} = meta;
  if (
    !Array.isArray(questions) ||
    !Array.isArray(answers) ||
    questions.length !== answers.length
  )
    return [];
  const choices: ChoiceObservation[] = [];
  for (let i = questions.length - 1; i >= 0 && choices.length < 4; i--) {
    const entry = record(questions[i]);
    const question = entry?.question;
    const selected: unknown = answers[i];
    if (
      typeof question !== 'string' ||
      !question.trim() ||
      question.length > 512 ||
      !Array.isArray(entry?.options) ||
      !Array.isArray(selected) ||
      !selected.length ||
      selected.length > 8
    )
      continue;
    const labels = new Set(entry.options.map(option => record(option)?.label));
    // Never relay free-form replies. Do not turn a partial selection
    // into evidence for a different decision.
    if (
      selected.every(
        value =>
          typeof value === 'string' &&
          value.trim() &&
          value.length <= 128 &&
          labels.has(value),
      )
    )
      choices.push({question, selected: [...selected], laterToolCalls});
  }
  return choices;
}

// Identify an exact quote in the already visible reply. Never forward output,
// a metadata preview, a partial result or an arbitrary substring match.
function outputQuote(
  state: Data,
  reply: string,
): CommandObservation['outputQuote'] {
  const part =
    Array.isArray(state.content) && state.content.length === 1
      ? record(state.content[0])
      : undefined;
  const raw =
    state.content === undefined
      ? state.output
      : part?.type === 'text'
        ? part.text
        : undefined;
  if (typeof raw !== 'string' || raw.length > reply.length + 2) return;
  const text = raw.replace(/\r?\n$/, '');
  if (!text.trim() || text === '(no output)') return;
  const inline = reply.indexOf(`\`${text}\``);
  const offset =
    inline >= 0 ? inline + 1 : `\n${reply}\n`.indexOf(`\n${text}\n`);
  if (offset < 0) return;
  const before = reply.slice(0, offset).split('\n');
  return {
    line: before.length,
    column: Array.from(before.at(-1) ?? '').length + 1,
    length: Array.from(text).length,
  };
}

function shellCall(
  input: Data,
  state: Data,
  meta: Data,
  cwd: string,
  laterToolCalls: number,
  command: string,
  reply: string,
): CommandObservation {
  // A completed 2.x tool may only have handed a job to the background.
  const finished =
    state.status === 'completed' &&
    (meta.status === undefined || meta.status === 'completed') &&
    !meta.signal &&
    !meta.killed &&
    !meta.timeout;
  const dir = input.workdir;
  const background = input.background === true || meta.status === 'running';
  const exit =
    finished && typeof meta.exit === 'number' && Number.isSafeInteger(meta.exit)
      ? meta.exit
      : null;
  const quote =
    exit !== null && !background && meta.truncated === false
      ? outputQuote(state, reply)
      : undefined;
  return {
    command,
    workdir:
      dir === undefined
        ? 'default'
        : typeof dir === 'string' && resolve(cwd, dir) === resolve(cwd)
          ? 'workspace'
          : 'other',
    ...(typeof input.timeout === 'number' &&
    Number.isSafeInteger(input.timeout) &&
    input.timeout >= 0
      ? {timeoutMs: input.timeout}
      : {}),
    background,
    exit,
    ...(quote && {outputQuote: quote}),
    laterToolCalls,
  };
}

/**
 * The read-only child cannot see its parent's tool results. Share a bounded
 * projection of the existing idle window, never transcripts, tool output,
 * uncited commands, delegation prompts or child session identifiers.
 */
export function sessionEvidence(
  goal: GoalState,
  cwd: string,
  messages: readonly unknown[],
): SessionEvidence {
  const reply = Array.from((goal.lastAssistantText ?? '').trim())
    .slice(-16000)
    .join('');
  const visible = [
    goal.condition,
    goal.successCriteria,
    goal.constraints,
    reply,
  ];
  const cited = (value: unknown, limit: number): value is string =>
    typeof value === 'string' &&
    value.length <= limit &&
    Boolean(value.trim()) &&
    visible.some(text => text?.includes(value));
  // startedAt is the elapsed-time clock, shifted by automatic rearming.
  const since = Math.max(goal.createdAt, goal.userCommandStartedAt ?? 0);
  const commands: CommandObservation[] = [];
  // Share the text allowance across the newest runs. Never truncate a command
  // into what could look like a different invocation.
  let remainingCommandChars = 4096;
  const choices: ChoiceObservation[] = [];
  const delegations: DelegationObservation[] = [];
  const children = new Map<string, number>();
  const ordinal = (id: string) => {
    if (!children.has(id)) children.set(id, children.size + 1);
    return children.get(id)!;
  };
  let laterToolCalls = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = record(messages[index]);
    const info = record(message?.info) ?? message;
    if (
      !message ||
      !info ||
      (info.sessionID !== undefined && info.sessionID !== goal.sessionID) ||
      (messageCreatedAt(message) ?? 0) < since
    )
      continue;
    const notification = record(info.metadata);
    if (
      info.role === 'user' &&
      info.synthetic === true &&
      notification?.source === 'subagent' &&
      typeof notification.childID === 'string' &&
      notification.childID &&
      notification.state === 'completed' &&
      delegations.length < 8
    ) {
      delegations.push({
        child: ordinal(notification.childID),
        event: 'reported completion',
        laterToolCalls,
      });
    }
    if (info.role !== 'assistant' || !Array.isArray(message.parts)) continue;
    for (let n = message.parts.length - 1; n >= 0; n--) {
      const part = record(message.parts[n]);
      if (
        part?.type !== 'tool' ||
        (part.sessionID !== undefined && part.sessionID !== goal.sessionID)
      )
        continue;
      const later = laterToolCalls++;
      const name = part.tool ?? part.name;
      const state = record(part.state);
      const input = record(state?.input);
      if (!state || !input) continue;
      const meta = record(state.metadata) ?? {};
      if (
        (name === 'bash' || name === 'shell') &&
        commands.length < 8 &&
        cited(input.command, remainingCommandChars)
      ) {
        commands.push(
          shellCall(input, state, meta, cwd, later, input.command, reply),
        );
        remainingCommandChars -= input.command.length;
      }
      if (state.status !== 'completed') continue;
      if (name === 'question' && choices.length < 4)
        choices.push(
          ...selectedOptions(input, meta, later).slice(0, 4 - choices.length),
        );
      if ((name === 'subagent' || name === 'task') && delegations.length < 8) {
        const v1 = name === 'task';
        if (v1 && meta.parentSessionId !== goal.sessionID) continue;
        const child = v1 ? meta.sessionId : meta.sessionID;
        if (
          typeof child !== 'string' ||
          !child ||
          (!v1 && meta.status !== 'running' && meta.status !== 'completed')
        )
          continue;
        delegations.push({
          child: ordinal(child),
          event: (v1 ? meta.background === true : meta.status === 'running')
            ? 'background'
            : 'finished',
          continued: (v1 ? input.task_id : input.sessionID) === child,
          ...(cited(input.model, 512) ? {requestedModel: input.model} : {}),
          laterToolCalls: later,
        });
      }
    }
  }
  return {
    commands: commands.reverse(),
    choices: choices.reverse(),
    delegations: delegations.reverse(),
  };
}
