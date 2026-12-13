/**
 * Argument parsers for /goal commands: quote stripping, flag parsers,
 * objective splitting, budget shorthand, and dispatch detectors.
 * Pure parsing with no session context.
 */

import type {GoalMode, GoalState, GoalStateMachine} from './state-machine.ts';
import {exceedsGoalTermLimit, MAX_GOAL_OBJECTIVE_LENGTH} from './goal-types.ts';
import type {CreateGoalOptions} from './tools.ts';

export const CLEAR_COMMANDS = new Set([
  'clear',
  'stop',
  'off',
  'reset',
  'none',
  'cancel',
]);
export const STATUS_COMMANDS = new Set(['status', 'info']);
export const HISTORY_COMMANDS = new Set(['history', 'log']);
export const LIST_COMMANDS = new Set(['list', 'ls']);

export const NO_ARG_SUBCOMMANDS = new Set([
  'status',
  'info',
  'history',
  'log',
  'list',
  'ls',
  'pause',
  'resume',
  'handback',
  'review',
  'review-payload',
]);

/**
 * Every first token that introduces a goal subcommand. A first token that is
 * not one of these makes the whole line a bare objective — the zero-flag
 * `/goal <objective>` form. Kept in sync with the dispatch chain in
 * handleCommand and used solely for dispatch identity.
 */
export const SUBCOMMAND_ROOTS = new Set([
  'status',
  'info',
  'history',
  'log',
  'list',
  'ls',
  'clear',
  'stop',
  'off',
  'reset',
  'none',
  'cancel',
  'pause',
  'resume',
  'accept',
  'accept-proposal',
  'reject',
  'reject-proposal',
  'handback',
  'review',
  'review-payload',
  'edit',
  'focus',
  'checkpoint',
  'add',
  'sequence',
]);

/** Reporting commands never change goal state, including handback/review. */
export const READ_ONLY_SUBCOMMANDS = new Set([
  'status',
  'info',
  'history',
  'log',
  'list',
  'ls',
  'handback',
  'review',
  'review-payload',
]);

export type GoalCommandAction =
  | 'set'
  | 'status'
  | 'history'
  | 'list'
  | 'clear'
  | 'pause'
  | 'resume'
  | 'accept'
  | 'reject'
  | 'handback'
  | 'review'
  | 'edit'
  | 'focus'
  | 'checkpoint'
  | 'add'
  | 'sequence'
  | 'invalid';

export interface ParsedGoalCommand {
  action: GoalCommandAction;
  root: string | null;
  operand: string;
  verbose: boolean;
  readOnly: boolean;
}

export const ATTACHMENT_ACTIVATION_ERROR =
  'File, agent, and skill attachments can only be included when starting or resuming a goal.';

/**
 * The single syntax decision used by execution, attachment admission and replay.
 * Reporting flags retain their existing whitespace grammar. Lifecycle verbs use
 * horizontal separators; a newline immediately after a verb is objective text.
 * Clear aliases only dispatch with zero or one operand, so natural-language
 * objectives such as "clear the stale cache" still take the set path.
 */
export function parseGoalCommand(line: string): ParsedGoalCommand {
  const trimmed = line.trim();
  const result = (
    action: GoalCommandAction,
    root: string | null,
    operand = '',
    verbose = false,
  ): ParsedGoalCommand => ({
    action,
    root,
    operand,
    verbose,
    readOnly:
      action === 'status' ||
      action === 'history' ||
      action === 'list' ||
      action === 'handback' ||
      action === 'review',
  });
  let statusKey = trimmed;
  let verbose = false;
  if (/(?:^|\s+)--(?:verbose|full)$/i.test(statusKey)) {
    const candidate = statusKey
      .replace(/(?:^|\s+)--(?:verbose|full)$/i, '')
      .trim();
    if (!candidate || STATUS_COMMANDS.has(candidate.toLowerCase())) {
      statusKey = candidate;
      verbose = true;
    }
  }
  if (!statusKey || STATUS_COMMANDS.has(statusKey.toLowerCase()))
    return result('status', statusKey.toLowerCase() || null, '', verbose);
  const history = /^(history|log)(?:\s+(--verbose|--full))?$/i.exec(trimmed);
  if (history)
    return result('history', history[1].toLowerCase(), '', Boolean(history[2]));
  const list = /^(list|ls)(?:\s+(all))?$/i.exec(trimmed);
  if (list)
    return result('list', list[1].toLowerCase(), list[2]?.toLowerCase() ?? '');
  const token = /^([A-Za-z][A-Za-z-]*)(?:[ \t]+([\s\S]*))?$/.exec(trimmed);
  const root = token?.[1].toLowerCase();
  if (!root || !SUBCOMMAND_ROOTS.has(root)) return result('set', null, trimmed);
  if (CLEAR_COMMANDS.has(root)) {
    // A quoted blank is an explicit invalid reference. Keep it intact so
    // it can neither clear the session nor become a replacement objective.
    const target = token?.[2] ?? '';
    if (!/\s/.test(target) || !stripWrappingQuotes(target).trim())
      return result('clear', root, target);
    return result('set', null, trimmed);
  }
  const operand = token?.[2]?.trim() ?? '';
  if (
    STATUS_COMMANDS.has(root) ||
    HISTORY_COMMANDS.has(root) ||
    LIST_COMMANDS.has(root)
  )
    return result('invalid', root, operand);
  const action =
    root === 'accept-proposal'
      ? 'accept'
      : root === 'reject-proposal'
        ? 'reject'
        : root === 'review-payload'
          ? 'review'
          : root;
  return result(action as GoalCommandAction, root, operand);
}

export function isReadOnlyGoalCommand(line: string): boolean {
  return parseGoalCommand(line).readOnly;
}

function isQuote(char: string): boolean {
  return char === '"' || char === "'" || char === '`';
}

function wordCharacter(char?: string): boolean {
  return /[\p{L}\p{M}\p{N}_]/u.test(char ?? '');
}

/** Find the matching delimiter once, respecting escaped quotes and prose
 * apostrophes. The end of the string denotes an unclosed span. */
function quoteEnd(input: string, start: number): number {
  const quote = input[start];
  for (let i = start + 1; i < input.length; i++) {
    if (input[i] === '\\') {
      i++;
      continue;
    }
    if (input[i] !== quote) continue;
    if (
      quote === "'" &&
      wordCharacter(input[i - 1]) &&
      wordCharacter(input[i + 1])
    )
      continue;
    return i;
  }
  return input.length;
}

export function stripWrappingQuotes(text: string): string {
  if (!isQuote(text[0]) || quoteEnd(text, 0) !== text.length - 1) return text;
  return text.slice(1, -1).replaceAll('\\' + text[0], text[0]);
}

interface ParsedGoalArgs {
  condition: string;
  options: CreateGoalOptions;
  tokenBudget: number | null;
  errors: string[];
}

const FLAG_PARSERS: Record<string, (value: string) => number> = {
  '--max-turns': v => parsePositiveInt(v, 'max-turns'),
  '--max-duration-ms': v => parsePositiveInt(v, 'max-duration-ms'),
  '--max-minutes': v => parsePositiveInt(v, 'max-minutes', 60_000),
  '--max-tokens': v => parsePositiveInt(v, 'max-tokens'),
  '--cooldown-ms': v => parseNonNegativeInt(v, 'cooldown-ms'),
  '--no-progress-threshold': v =>
    parseNonNegativeInt(v, 'no-progress-threshold'),
  '--no-progress-turns': v => parseNonNegativeInt(v, 'no-progress-turns'),
  '--no-tool-turns': v => parseNonNegativeInt(v, 'no-tool-turns'),
  '--max-recovery-turns': v => parseNonNegativeInt(v, 'max-recovery-turns'),
  '--max-unchanged-results': v =>
    parseNonNegativeInt(v, 'max-unchanged-results'),
  '--max-blocked-turns': v => parseNonNegativeInt(v, 'max-blocked-turns'),
};

export function parsePositiveInt(
  value: string,
  flag: string,
  scale = 1,
): number {
  const parsed = Number(value) * scale;
  if (!/^\+?\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(
      `--${flag} must be a positive integer up to ${Math.floor(Number.MAX_SAFE_INTEGER / scale)} (got "${value}")`,
    );
  }
  return parsed;
}

export function parseNonNegativeInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!/^\+?\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(
      `--${flag} must be a non-negative integer up to ${Number.MAX_SAFE_INTEGER} (got "${value}")`,
    );
  }
  return parsed;
}

export function splitObjectives(
  input: string,
  errors: string[] = [],
): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === "'" && wordCharacter(input[i - 1])) continue;
    if (isQuote(char)) {
      i = quoteEnd(input, i);
      if (i === input.length) {
        errors.push('Missing closing quote in sequence objective.');
        return [];
      }
    } else if (char === ';' || char === '\n') {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts
    .map(p => stripWrappingQuotes(p.trim()))
    .filter(part => part.trim());
}

export function parseBudgetShorthand(
  value: string,
  flag: '--budget' | '--token-budget' = '--budget',
): number {
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(value.trim());
  if (!match)
    throw new Error(
      `${flag} must be a number with optional k/m suffix (got "${value}")`,
    );
  // Shift the decimal point as text. Binary rounding can turn 1.001k
  // into a fraction or drop a sub-token remainder on a large limit.
  const [whole, fraction = ''] = match[1].split('.');
  const suffix = match[2]?.toLowerCase();
  const scale = suffix === 'k' ? 3 : suffix === 'm' ? 6 : 0;
  const result = Number(whole + fraction.slice(0, scale).padEnd(scale, '0'));
  if (
    /[1-9]/.test(fraction.slice(scale)) ||
    !Number.isSafeInteger(result) ||
    result <= 0
  ) {
    throw new Error(
      `${flag} must resolve to a positive integer (got "${value}")`,
    );
  }
  return result;
}

/** Split only outside quoted spans. A quoted shell command may itself
 * contain options, equals signs, or significant whitespace. */
function argumentTokens(input: string, errors: string[]): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < input.length) {
    if (/\s/.test(input[i])) {
      i++;
      continue;
    }
    let start = i;
    if (input.startsWith('--', i)) {
      while (i < input.length && !/[\s=]/.test(input[i])) i++;
      tokens.push(input.slice(start, i));
      if (input[i] !== '=') continue;
      start = ++i;
    }
    if (isQuote(input[i])) {
      i = quoteEnd(input, i);
      if (i === input.length) {
        const last = tokens.at(-1);
        errors.push(
          last?.startsWith('--')
            ? 'Missing closing quote in flag value ' + last
            : 'Missing closing quote in objective',
        );
        break;
      }
      i++;
    }
    while (i < input.length && !/\s/.test(input[i])) i++;
    tokens.push(input.slice(start, i));
  }
  return tokens;
}

function parseGoalArguments(input: string): ParsedGoalArgs {
  const conditionParts: string[] = [];
  const options: CreateGoalOptions = {};
  let tokenBudget: number | null = null;
  const errors: string[] = [];
  const tokens = argumentTokens(input, errors);

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    const flagMatch = /^--(.+)$/.exec(token);

    if (!flagMatch) {
      conditionParts.push(token);
      i++;
      continue;
    }

    const flag = `--${flagMatch[1].toLowerCase()}`;

    if (flag === '--success' || flag === '--success-criteria') {
      const value = readQuotedValue(tokens, ++i);
      if (value.error) {
        errors.push(`${value.error} ${flag}`);
        break;
      }
      options.successCriteria = value.text;
      i = value.nextIndex;
    } else if (flag === '--constraints' || flag === '--non-goals') {
      const value = readQuotedValue(tokens, ++i);
      if (value.error) {
        errors.push(`${value.error} ${flag}`);
        break;
      }
      options.constraints = value.text;
      i = value.nextIndex;
    } else if (
      flag === '--pointer' ||
      flag === '--pointers' ||
      flag === '--artifact-pointer' ||
      flag === '--artifact-pointers'
    ) {
      const value = readQuotedValue(tokens, ++i);
      if (value.error) {
        errors.push(`${value.error} ${flag}`);
        break;
      }
      const newPointers = value.text
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (newPointers.length === 0) {
        errors.push(`Missing value for flag ${flag}`);
        break;
      }
      options.artifactPointers = [
        ...(options.artifactPointers ?? []),
        ...newPointers,
      ];
      i = value.nextIndex;
    } else if (flag === '--mode') {
      const value = readQuotedValue(tokens, ++i);
      if (value.error) {
        errors.push(`${value.error} ${flag}`);
        break;
      }
      const mode = value.text.toLowerCase();
      if (mode !== 'normal' && mode !== 'ordered') {
        errors.push(
          `--mode must be "normal" or "ordered" (got "${value.text}")`,
        );
        break;
      }
      options.mode = mode as GoalMode;
      i = value.nextIndex;
    } else if (flag === '--budget') {
      const value = readQuotedValue(tokens, ++i);
      if (value.error) {
        errors.push(`${value.error} ${flag}`);
        break;
      }
      try {
        options.maxTokens = parseBudgetShorthand(value.text);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
      i = value.nextIndex;
    } else if (flag === '--token-budget') {
      const value = readQuotedValue(tokens, ++i);
      if (value.error) {
        errors.push(`${value.error} ${flag}`);
        break;
      }
      try {
        tokenBudget = parseBudgetShorthand(value.text, flag);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
      i = value.nextIndex;
    } else {
      const parser = FLAG_PARSERS[flag];
      if (parser) {
        const value = readQuotedValue(tokens, ++i);
        if (value.error) {
          errors.push(`${value.error} ${flag}`);
          break;
        }
        try {
          const parsed = parser(value.text);
          if (flag === '--max-turns') options.maxTurns = parsed;
          else if (flag === '--max-duration-ms') options.maxDurationMs = parsed;
          else if (flag === '--max-minutes') options.maxDurationMs = parsed;
          else if (flag === '--max-tokens') options.maxTokens = parsed;
          else if (flag === '--cooldown-ms') options.minDelayMs = parsed;
          else if (flag === '--no-progress-threshold')
            options.noProgressTokenThreshold = parsed;
          else if (flag === '--no-progress-turns')
            options.noProgressTurnsBeforePause = parsed;
          else if (flag === '--no-tool-turns')
            options.noToolCallTurnsBeforePause = parsed;
          else if (flag === '--max-recovery-turns')
            options.maxRecoveryTurns = parsed;
          else if (flag === '--max-unchanged-results')
            options.maxUnchangedResults = parsed;
          else if (flag === '--max-blocked-turns')
            options.maxBlockedTurns = parsed;
        } catch (e) {
          errors.push(e instanceof Error ? e.message : String(e));
        }
        i = value.nextIndex;
      } else {
        errors.push(`Unknown flag: ${flag}`);
        break;
      }
    }
  }

  const condition = stripWrappingQuotes(conditionParts.join(' ').trim());
  if (exceedsGoalTermLimit(options))
    errors.push(
      `Success criteria, constraints and each artifact pointer must be ${MAX_GOAL_OBJECTIVE_LENGTH} characters or fewer.`,
    );
  return {
    condition: condition.trim() ? condition : '',
    options,
    tokenBudget,
    errors,
  };
}

/**
 * Subcommands whose handler takes the rest of the line verbatim as its operand
 * and does not parse flags. For these, `--something` is part of the operand, so
 * canonicalization must not strip it: `focus a --max-turns 20` targets a
 * different goal reference than `focus a`, and `checkpoint x --max-turns 20`
 * saves a different summary.
 */
const RAW_OPERAND_ROOTS = new Set(['edit', 'focus', 'checkpoint']);

/**
 * Evaluates whether a `/goal` line is a bare objective (i.e. not prefixed by
 * a subcommand root, causing the handler to treat it as `set` via `replaceGoals`).
 *
 * This distinction is critical for duplicate-dispatch detection: while the canonical
 * key intentionally folds `add` and `set` together (both create goals), a missed
 * duplicate on `add` merely adds an extra goal, whereas a missed duplicate on a bare
 * objective triggers `replaceGoals`, replacing the focused unfinished goal.
 */
export function isBareGoalObjective(line: string): boolean {
  return parseGoalCommand(line).action === 'set';
}

export type GoalCommandOperation =
  'set' | 'clear' | 'resume' | 'edit' | 'add' | 'sequence' | 'other';

export function classifyGoalCommandOperation(
  line: string,
): GoalCommandOperation {
  const {action} = parseGoalCommand(line);
  return action === 'set' ||
    action === 'clear' ||
    action === 'resume' ||
    action === 'edit' ||
    action === 'add' ||
    action === 'sequence'
    ? action
    : 'other';
}

/**
 * Canonical identity of a goal subcommand line, used for duplicate-dispatch detection.
 *
 * Resolves non-semantic differences introduced when models reproduce submission
 * text (whitespace, quoting, casing, diacritics, and flag order/omissions).
 *
 * The canonicalization strictly mirrors handler behavior:
 * - `add` and bare objectives strip flags via `parseGoalArguments`.
 * - `edit`, `focus`, and `checkpoint` preserve operands verbatim.
 * - `sequence` splits on `;` and newlines into an ordered list of objectives.
 */
export function canonicalGoalDispatch(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return '';

  const command = parseGoalCommand(trimmed);
  const subcommand = command.action === 'add' ? 'set' : command.action;
  const rest = command.operand;
  if (subcommand === 'status' || subcommand === 'history')
    return `${subcommand}\u0000${command.verbose ? 'full' : ''}`;
  if (subcommand === 'invalid') return `invalid\u0000${trimmed}`;
  if (subcommand === 'sequence') {
    // Sequences match on parsed objective lists rather than raw text.
    // Duplicate misses on sequences are destructive (replacing all active goals),
    // so objectives are normalized across casing, quoting, whitespace, and trailing punctuation.
    const parts = splitObjectives(rest).map(part =>
      normalizeObjectiveText(part),
    );
    return `${subcommand}\u0000${parts.join('\u0001')}`;
  }
  if (RAW_OPERAND_ROOTS.has(subcommand)) {
    // Exact operand matching: only `edit` strips quotes; `focus` and `checkpoint` take
    // the raw slice to avoid false matches across distinct references or summaries.
    const operand = subcommand === 'edit' ? stripWrappingQuotes(rest) : rest;
    return `${subcommand}\u0000${operand}`;
  }

  // References and proposal IDs are case-sensitive and do not parse flags.
  if (subcommand !== 'set') return `${subcommand}\u0000${rest}`;
  // Parse `add` and bare objectives using the standard argument parser so flags are
  // extracted and the objective text is normalized.
  const condition = parseGoalArguments(rest).condition;
  return `${subcommand}\u0000${normalizeObjectiveText(condition)}`;
}

/**
 * Normalizes text variations commonly introduced by language models:
 * casing, diacritics, quotes, repeated whitespace, and trailing punctuation.
 * Structural internal punctuation (`;`, `,`, `:`) is preserved.
 */
export function normalizeObjectiveText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/["'`]/g, '')
    .replace(/[.!?]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function readQuotedValue(
  tokens: string[],
  startIndex: number,
): {text: string; nextIndex: number; error?: string} {
  while (tokens[startIndex] === '=') startIndex++;
  if (startIndex >= tokens.length || tokens[startIndex] === '') {
    return {text: '', nextIndex: startIndex, error: 'Missing value for flag'};
  }
  const first = tokens[startIndex];
  if (isQuote(first[0])) {
    // argumentTokens already kept the whole quoted span. Never scan ahead
    // through a later flag to find a second closing delimiter.
    if (quoteEnd(first, 0) !== first.length - 1)
      return {
        text: '',
        nextIndex: startIndex,
        error: 'Invalid quoted value for flag',
      };
    const inner = stripWrappingQuotes(first);
    return {text: inner.trim() ? inner : '', nextIndex: startIndex + 1};
  }
  if (/^--./.test(first)) {
    return {text: '', nextIndex: startIndex, error: 'Missing value for flag'};
  }
  return {text: first, nextIndex: startIndex + 1};
}

export type GoalRefResolution =
  | {ok: true; goal: GoalState}
  | {ok: false; reason: 'none' | 'ambiguous'; matches: number};

/**
 * Resolve a goal reference to exactly one goal: 1-based index, full id, or
 * unique prefix. An ambiguous prefix is an error, never a silent fallback.
 */
export function resolveGoalRef(
  goals: GoalState[],
  ref: string,
): GoalRefResolution {
  const trimmed = ref.trim();
  if (/^\d+$/.test(trimmed)) {
    const index = Number.parseInt(trimmed, 10);
    const goal =
      index >= 1 && index <= goals.length ? goals[index - 1] : undefined;
    if (goal) return {ok: true, goal};
  }
  const exact = goals.find(g => g.goalId === trimmed);
  if (exact) return {ok: true, goal: exact};
  const prefixed = goals.filter(g => g.goalId.startsWith(trimmed));
  if (prefixed.length === 1) return {ok: true, goal: prefixed[0]!};
  if (prefixed.length > 1)
    return {ok: false, reason: 'ambiguous', matches: prefixed.length};
  return {ok: false, reason: 'none', matches: 0};
}

const GOAL_ID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Split an optional leading goal ID off a free-text operand (`edit`, `checkpoint`).
 */
export function splitLeadingGoalId(
  goals: GoalState[],
  operand: string,
): {goalId: string | null; rest: string} {
  // A missing operand still belongs to its explicit target. Falling back
  // to the focused goal here would turn an ID into a new objective or note.
  const space = operand.search(/\s/);
  const candidate = space < 0 ? operand : operand.slice(0, space);
  if (GOAL_ID_SHAPE.test(candidate) || goals.some(g => g.goalId === candidate))
    return {
      goalId: candidate,
      rest: operand.slice(candidate.length).trimStart(),
    };
  return {goalId: null, rest: operand};
}

/**
 * Resolves the state machine targeted by a free-text verb: either the named goal
 * or the currently focused goal if none was named.
 */
export function resolveOperandMachine(
  session: {
    getMachine: () => GoalStateMachine | null;
    getMachineById?: (goalId: string) => GoalStateMachine | null;
  },
  named: string | null,
): {machine: GoalStateMachine | null; error?: string} {
  if (named === null) return {machine: session.getMachine()};
  const machine = session.getMachineById?.(named) ?? null;
  return machine
    ? {machine}
    : {
        machine: null,
        error: `Goal ${named} could not be resolved in this session.`,
      };
}

export {parseGoalArguments};
