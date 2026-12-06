/**
 * Correlates a submitted human message with its completed answer in a 1.x host.
 *
 * The v1.19.6 host stores messages and parts in `message` and `part` (core's
 * session/sql.ts). Its prompt loop follows assistant.parentID and continues
 * after tool steps, even if a provider labels a step containing tools `stop`.
 * A completed timestamp alone therefore does not identify the human's answer.
 */
import {Database} from 'bun:sqlite';

export interface CompletedHumanReply {
  userMessageID: string;
  assistantMessageID: string;
}

/** The caller supplies a unique message text and its goal's owning session. */
export function readCompletedHumanReply(
  db: Database,
  sessionID: string,
  text: string,
): CompletedHumanReply | null {
  return db
    .query<CompletedHumanReply, [string, string]>(
      `SELECT human.id AS userMessageID, reply.id AS assistantMessageID
       FROM message AS human
       JOIN message AS reply
         ON reply.session_id = human.session_id
        AND json_extract(reply.data, '$.parentID') = human.id
       WHERE human.session_id = ?
         AND json_extract(human.data, '$.role') = 'user'
         AND EXISTS (
           SELECT 1 FROM part
           WHERE part.message_id = human.id
             AND part.session_id = human.session_id
             AND json_extract(part.data, '$.type') = 'text'
             AND json_extract(part.data, '$.text') = ?
             AND COALESCE(json_extract(part.data, '$.synthetic'), 0) = 0
             AND COALESCE(json_extract(part.data, '$.ignored'), 0) = 0
         )
         AND json_extract(reply.data, '$.role') = 'assistant'
         AND json_type(reply.data, '$.time.completed') = 'integer'
         AND length(json_extract(reply.data, '$.finish')) > 0
         AND json_extract(reply.data, '$.finish') NOT IN
           ('tool-calls', 'unknown', 'error', 'content-filter')
         AND json_extract(reply.data, '$.error') IS NULL
         AND COALESCE(json_extract(reply.data, '$.summary'), 0) = 0
         AND EXISTS (
           SELECT 1 FROM part
           WHERE part.message_id = reply.id
             AND part.session_id = reply.session_id
             AND json_extract(part.data, '$.type') = 'text'
             AND length(trim(json_extract(part.data, '$.text'))) > 0
             AND COALESCE(json_extract(part.data, '$.ignored'), 0) = 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM part
           WHERE part.message_id = reply.id
             AND part.session_id = reply.session_id
             AND json_extract(part.data, '$.type') = 'tool'
             AND COALESCE(json_extract(part.data, '$.metadata.providerExecuted'), 0) = 0
         )
       LIMIT 1`,
    )
    .get(sessionID, text);
}

// Exit 1 means the matching answer is still absent; exit 2 is an observation
// failure, which the campaign must report instead of treating as model latency.
if (import.meta.main) {
  try {
    const [path, sessionID, text] = process.argv.slice(2);
    if (!path || !sessionID || !text) {
      throw new Error('Usage: read-v1-human-reply.ts <db> <sessionID> <text>');
    }
    const db = new Database(path, {readonly: true});
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const reply = readCompletedHumanReply(db, sessionID, text);
      if (reply) console.log(JSON.stringify(reply));
      process.exitCode = reply ? 0 : 1;
    } finally {
      db.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
