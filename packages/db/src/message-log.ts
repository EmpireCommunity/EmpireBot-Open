import type { DataClient, DataReport, ExportSection, Person, RecordedEvent } from '@empirecommunity/bot-contracts';

import type { Pool } from './connection.js';
import { personFilter } from './person.js';
import { lockPerson } from './privacy.js';
import { transaction } from './transaction.js';

/**
 * The message log: what is written of a message event, and what export, erase and purge do with it
 * (docs/contracts/messages.md, "Message log", and data.md, "Tables of messages"). The text of members is in two columns
 * and goes nowhere else: every statement takes it as a parameter.
 */

/** Versions kept of one message: the first and the latest ones. */
export const MAX_VERSIONS = 10;
/** Messages a purge removes in one transaction. */
export const PURGE_MESSAGES = 1000;
// Small: a row may hold eleven texts of 4,000 characters.
const EXPORT_PAGE = 100;

// The switch of a server where the log records, and its settings: `privacyPolicyUrl`, `ignoredChannelIds` and
// `noticeChannelId`, at version 1. A shape this does not know records nothing.
const LOG = 'empirebot.guild_module m JOIN empirebot.guild_setting s USING (guild_id, module_id)';
const RECORDING = `m.guild_id = $1::bigint AND m.module_id = 'message-log' AND m.enabled AND s.schema_version = 1
  AND jsonb_typeof(s.data -> 'ignoredChannelIds') = 'array' AND coalesce(s.data ->> 'privacyPolicyUrl', '') <> ''`;

/** Whether one of the places is skipped: an ignored channel or category, or the notice channel of the log. */
const skipped = (places: string) =>
  `((s.data -> 'ignoredChannelIds') || jsonb_build_array(s.data -> 'noticeChannelId')) ?| array_remove(${places}, NULL)`;

// A deletion the member asked for covers what was posted before it (the time in the message id).
const erased = (author: string, posted: string) =>
  `EXISTS (SELECT 1 FROM empirebot.deletion_tombstone t
            WHERE t.guild_id = $1::bigint AND t.user_id = ${author} AND t.at >= ${posted})`;

// When a channel last became recorded, as the settings' own service writes it: a save that records nothing new does not
// move it, so messages still queued then are kept. Settings without it count from when they were saved.
const RECORDED_SINCE = `coalesce(CASE WHEN pg_input_is_valid(s.data ->> 'recordedSince', 'timestamptz')
    THEN (s.data ->> 'recordedSince')::timestamptz END, s.updated_at)`;

/** What the writer changed in a message it held: what the notice channel tells, without text or author. */
export interface LogChange {
  readonly guildId: string;
  readonly channelId: string;
  readonly parentChannelId: string | null;
  readonly messageId: string;
  readonly kind: 'edited' | 'deleted';
  /** One of many deleted at once. */
  readonly bulk: boolean;
}

const PLACE = `channel_id::text AS "channelId", parent_channel_id::text AS "parentChannelId"`;

/** NUL and lone surrogates are refused by the database: replaced, so that one text loses nothing else. */
const storable = (text: string) => text.replaceAll('\u0000', '\uFFFD').toWellFormed();

type Created = Extract<RecordedEvent, { kind: 'created' }>;
type Edited = Extract<RecordedEvent, { kind: 'edited' }>;
type Deleted = Extract<RecordedEvent, { kind: 'deleted' }>;
type Removed = Extract<RecordedEvent, { kind: 'removed' }>;

// The writer, erase and purge take message rows in no common order: PostgreSQL may end one side of a deadlock, and each
// of the three tries again.
//
// Under the member's privacy lock, and checked against the tombstone by the same statement: a deletion confirmed while
// this waits for the lock is seen.
async function insert(tx: DataClient, event: Created): Promise<void> {
  await lockPerson(tx, { guildId: event.guildId, userId: event.authorId });
  await tx.query(
    `INSERT INTO empirebot.message_log_message
       (guild_id, message_id, channel_id, parent_channel_id, author_id, content, attachments, stickers, forwarded,
        posted_at)
     SELECT $1::bigint, $2::bigint, $3::bigint, $4::bigint, $5::bigint, $6::text, $7::int, $8::int, $9::boolean, p.posted
       FROM (SELECT to_timestamp((($2::bigint >> 22) + 1420070400000) / 1000.0) AS posted) p, ${LOG}
      WHERE ${RECORDING}
        -- Nothing from before the log was last turned on, or before its channels became recorded.
        AND p.posted >= greatest(m.updated_at, ${RECORDED_SINCE})
        AND NOT (${skipped('ARRAY[$3::text, $4::text, $10::text]')})
        AND NOT ${erased('$5::bigint', 'p.posted')}
     ON CONFLICT DO NOTHING`,
    [
      event.guildId,
      event.messageId,
      event.channelId,
      event.threadParentId,
      event.authorId,
      storable(event.content),
      event.attachments,
      event.stickers,
      event.forwarded,
      event.categoryId,
    ],
  );
}

// Only a stored message is edited: no edit stores a text the log does not hold already.
async function edit(tx: DataClient, event: Edited): Promise<LogChange[]> {
  const own = [event.guildId, event.messageId];
  const { rows } = await tx.query<{
    authorId: string;
    content: string;
    editedAt: Date | null;
    channelId: string;
    parentChannelId: string | null;
  }>(
    `SELECT author_id::text AS "authorId", content, edited_at AS "editedAt", ${PLACE}
       FROM empirebot.message_log_message WHERE guild_id = $1 AND message_id = $2 FOR UPDATE`,
    own,
  );
  const [stored] = rows;
  const content = storable(event.content);
  // The same text, or an edit delivered again or late.
  if (!stored || stored.content === content || (stored.editedAt?.getTime() ?? 0) >= event.editedAt) return [];
  await lockPerson(tx, { guildId: event.guildId, userId: stored.authorId });
  const at = new Date(event.editedAt);
  const { rows: added } = await tx.query<{ ordinal: number }>(
    `INSERT INTO empirebot.message_log_version (guild_id, message_id, ordinal, content, replaced_at)
     SELECT x.guild_id, x.message_id,
            1 + coalesce((SELECT max(v.ordinal) FROM empirebot.message_log_version v
                           WHERE v.guild_id = x.guild_id AND v.message_id = x.message_id), 0),
            x.content, $3::timestamptz
       FROM empirebot.message_log_message x
       LEFT JOIN empirebot.guild_channel c
         ON c.guild_id = x.guild_id AND c.channel_id = coalesce(x.parent_channel_id, x.channel_id),
            ${LOG}
      WHERE x.guild_id = $1::bigint AND x.message_id = $2::bigint AND ${RECORDING}
        AND NOT (${skipped('ARRAY[x.channel_id::text, x.parent_channel_id::text, c.parent_id::text]')})
        AND NOT ${erased('x.author_id', 'x.posted_at')}
     RETURNING ordinal`,
    [...own, at],
  );
  const [version] = added;
  if (!version) return [];
  await tx.query(
    'UPDATE empirebot.message_log_message SET content = $3, edited_at = $4 WHERE guild_id = $1 AND message_id = $2',
    [...own, content, at],
  );
  await tx.query(
    `DELETE FROM empirebot.message_log_version
      WHERE guild_id = $1 AND message_id = $2 AND ordinal > 1 AND ordinal <= $3::int`,
    [...own, version.ordinal - (MAX_VERSIONS - 1)],
  );
  const { channelId, parentChannelId } = stored;
  const { guildId, messageId } = event;
  return [{ guildId, messageId, channelId, parentChannelId, kind: 'edited', bulk: false }];
}

async function markDeleted(tx: DataClient, event: Deleted): Promise<LogChange[]> {
  const { rows } = await tx.query<{ messageId: string; channelId: string; parentChannelId: string | null }>(
    `UPDATE empirebot.message_log_message SET deleted_at = now()
      WHERE guild_id = $1 AND message_id = ANY($2::bigint[]) AND deleted_at IS NULL
     RETURNING message_id::text AS "messageId", ${PLACE}`,
    [event.guildId, event.messageIds],
  );
  const { guildId, bulk } = event;
  return rows.map((row) => ({ ...row, guildId, kind: 'deleted', bulk }));
}

// The bot removed them: marked, with the rule, which nothing later clears.
async function markRemoved(tx: DataClient, event: Removed): Promise<void> {
  await tx.query(
    `UPDATE empirebot.message_log_message SET removed_by_rule = $3, deleted_at = coalesce(deleted_at, now())
      WHERE guild_id = $1 AND message_id = ANY($2::bigint[])`,
    [event.guildId, event.messageIds, event.rule],
  );
}

/**
 * One transaction, in the order given: a batch the database refuses leaves nothing, and is the caller's to split.
 * Answers what it changed, once committed.
 */
export async function writeMessageLog(pool: Pool, events: readonly RecordedEvent[]): Promise<LogChange[]> {
  return transaction(pool, async (tx) => {
    // One writer serves every server: it waits on no lock and no statement for good.
    await tx.query(`SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '10s'`);
    const changes: LogChange[] = [];
    for (const event of events) {
      if (event.kind === 'created') await insert(tx, event);
      else if (event.kind === 'edited') changes.push(...(await edit(tx, event)));
      else if (event.kind === 'deleted') changes.push(...(await markDeleted(tx, event)));
      else await markRemoved(tx, event);
    }
    return changes;
  });
}

// What a purge removes: each names the messages of one reason, with $1 the time it is now.
const PAST_RETENTION = `
  SELECT x.guild_id, x.message_id FROM empirebot.message_log_message x, empirebot.retention_setting r
   WHERE x.posted_at <= $1::timestamptz - make_interval(days => r.message_log_retention_days)`;
const OF_DEPARTED = `
  SELECT x.guild_id, x.message_id FROM empirebot.member d, empirebot.retention_setting r, empirebot.message_log_message x
   WHERE d.left_at <= $1::timestamptz - make_interval(days => r.member_grace_days)
     AND x.guild_id = d.guild_id AND x.author_id = d.user_id`;
// The notice channel counts as ignored. A category is that of the mirror. It starts from the listed channels and looks
// each up by an index, so that a server that lists none has none of its messages read. A setting of a version this does
// not know removes nothing.
const listed = (column: 'channel_id' | 'parent_channel_id') => `
  SELECT found.guild_id, found.message_id FROM ignored i CROSS JOIN LATERAL (
    SELECT x.guild_id, x.message_id FROM empirebot.message_log_message x
     WHERE x.guild_id = i.guild_id AND x.${column} = i.id LIMIT $2) AS found`;
const OF_IGNORED = `
  WITH named AS (
    SELECT s.guild_id,
           CASE WHEN l.id ~ '^[0-9]+$' AND pg_input_is_valid(l.id, 'bigint') THEN l.id::bigint END AS id
      FROM empirebot.guild_setting s
     CROSS JOIN LATERAL jsonb_array_elements_text(
       (s.data -> 'ignoredChannelIds') || jsonb_build_array(s.data -> 'noticeChannelId')) AS l(id)
     WHERE s.module_id = 'message-log' AND s.schema_version = 1 AND $1::timestamptz IS NOT NULL
  ), ignored AS (
    SELECT guild_id, id FROM named WHERE id IS NOT NULL
    UNION
    SELECT n.guild_id, c.channel_id FROM named n
      JOIN empirebot.guild_channel c ON c.guild_id = n.guild_id AND c.parent_id = n.id
  )
  ${listed('channel_id')}
  UNION ALL
  ${listed('parent_channel_id')}`;

// At most PURGE_MESSAGES messages, with their versions, of the reasons given; the caller runs it again until it removes
// none.
async function removeFound(tx: DataClient, now: Date, reasons: readonly string[]): Promise<number> {
  let removed = 0;
  for (const found of reasons) {
    if (removed >= PURGE_MESSAGES) break;
    const { rowCount } = await tx.query(
      `DELETE FROM empirebot.message_log_message WHERE (guild_id, message_id) IN (${found} LIMIT $2)`,
      [now, PURGE_MESSAGES - removed],
    );
    removed += rowCount ?? 0;
  }
  return removed;
}

/** Past retention, of members gone longer than the grace, and of channels now ignored. */
export const purgeMessageLog = (tx: DataClient, now: Date): Promise<number> =>
  removeFound(tx, now, [PAST_RETENTION, OF_DEPARTED, OF_IGNORED]);

/** Past retention only. */
export const expireMessageLog = (tx: DataClient, now: Date): Promise<number> =>
  removeFound(tx, now, [PAST_RETENTION]);

/** The member's own messages, a page at a time: the next is read once this one is taken. */
export async function* exportMessageLog(db: DataClient, person: Person): AsyncGenerator<ExportSection> {
  const own = personFilter(person, { column: 'author_id' });
  for (let after = '0'; ; ) {
    const { rows } = await db.query<Record<string, unknown> & { messageId: string }>(
      `SELECT message_id::text AS "messageId", channel_id::text AS "channelId", posted_at AS "postedAt",
              edited_at AS "editedAt", deleted_at AS "deletedAt", removed_by_rule AS "removedByRule", content,
              attachments, stickers, forwarded,
              (SELECT coalesce(json_agg(json_build_object('content', v.content, 'replacedAt', v.replaced_at)
                                        ORDER BY v.ordinal), '[]'::json)
                 FROM empirebot.message_log_version v
                WHERE v.guild_id = x.guild_id AND v.message_id = x.message_id) AS "earlierTexts"
         FROM empirebot.message_log_message x
        WHERE ${own.where} AND message_id > $3::bigint ORDER BY message_id LIMIT ${EXPORT_PAGE}`,
      [...own.values, after],
    );
    const last = rows.at(-1);
    if (!last) return;
    yield { name: 'messages', records: rows };
    if (rows.length < EXPORT_PAGE) return;
    after = last.messageId;
  }
}

/** Every message of the member in the server, with its versions. */
export async function eraseFromMessageLog(tx: DataClient, person: Person): Promise<DataReport> {
  const own = personFilter(person, { column: 'author_id' });
  const { rowCount } = await tx.query(`DELETE FROM empirebot.message_log_message WHERE ${own.where}`, [...own.values]);
  return { deleted: rowCount ?? 0, anonymized: 0 };
}

export async function eraseServerMessageLog(tx: DataClient, guildId: string): Promise<void> {
  await tx.query('DELETE FROM empirebot.message_log_message WHERE guild_id = $1', [guildId]);
}
