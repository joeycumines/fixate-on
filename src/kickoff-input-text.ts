/**
 * Finds a withheld kickoff in a host checkpoint. After compaction, OpenCode 2.x
 * renders the messages it kept as text inside the checkpoint message, where
 * their IDs no longer identify them. The length and hash saved with each
 * unconfirmed input locate that text without storing the objective again.
 */

import {createHash} from 'node:crypto';

export interface KickoffInputText {
  length: number;
  sha256: string;
}

export interface UnconfirmedKickoffInput {
  sessionID: string;
  inputID: string;
  text?: KickoffInputText;
}

const hash = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

export const describeKickoffText = (text: string): KickoffInputText => ({
  length: text.length,
  sha256: hash(text),
});

export function isKickoffInputText(value: unknown): value is KickoffInputText {
  const text = value as {length?: unknown; sha256?: unknown} | null | undefined;
  return (
    Number.isSafeInteger(text?.length) &&
    (text!.length as number) > 0 &&
    typeof text!.sha256 === 'string'
  );
}

/** Labels from v2.5.1 session/recent-text.ts, at the start of each entry. */
const ENTRY = /^(?:\[User\]|\[Synthetic context\]): /gm;
/** Attachment names follow the text of the entry they belong to. */
const ENTRY_END =
  /(?:\n\[Attached [^\n]*\])*(?:\n\n|\n?$|(?=\n<\/recent-context>))/y;

/**
 * Drops an accepted input from the records. A rejected attempt keeps its ID
 * guard, but not the text it shares with the retry the host accepted.
 */
export function confirmKickoffRecord(
  records: readonly UnconfirmedKickoffInput[],
  inputID: string,
): UnconfirmedKickoffInput[] {
  const accepted = records.find(record => record.inputID === inputID)?.text;
  return records.flatMap(record => {
    if (record.inputID === inputID) return [];
    if (!accepted || record.text?.sha256 !== accepted.sha256) return [record];
    return [{sessionID: record.sessionID, inputID: record.inputID}];
  });
}

export function removeKickoffTexts(
  checkpoint: string,
  texts: readonly KickoffInputText[],
): string {
  if (texts.length === 0) return checkpoint;
  let result = '';
  let copied = 0;
  for (const entry of checkpoint.matchAll(ENTRY)) {
    if (entry.index < copied) continue;
    const start = entry.index + entry[0].length;
    for (const {length, sha256} of texts) {
      ENTRY_END.lastIndex = start + length;
      const end = ENTRY_END.exec(checkpoint);
      if (!end || hash(checkpoint.slice(start, start + length)) !== sha256)
        continue;
      result += checkpoint.slice(copied, entry.index);
      copied = end.index + end[0].length;
      break;
    }
  }
  return result + checkpoint.slice(copied);
}
