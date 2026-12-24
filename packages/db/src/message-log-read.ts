import type { DataClient } from '@empirecommunity/bot-contracts';

import type { Pool } from './connection.js';
import { transaction } from './transaction.js';

/**
 * What staff read of the message log (docs/contracts/messages.md, "Reading"): only messages edited or deleted and still
 * within retention, each read audited before its answer and counted against the reader's limit.
 */

/** Reads of one reader in ten minutes; past them the read is refused. */
export const LOG_READS = 30;
const ACTION = 'message-log.read';
const LIMIT_REASON = 'read_limit';

export interface LogRead {
  readonly guildId: string;
  readonly readerId: string;
  /** The message or channel read, or the member filtered by: never more than an id. */
  readonly target: { readonly kind: 'message' | 'channel' | 'member' | 'server'; readonly id: string };
}

/** `first` is true once in ten minutes: when staff are to be told. */
export interface Limited {
  readonly limited: true;
  readonly first: boolean;
}

export type Audited<Result> = { readonly limited: false; readonly result: Result } | Limited;

/**
 * The audit row, the limit and what `load` reads, in one transaction under one lock of the reader, so that parallel
 * reads cannot pass the limit. A refusal for the channel is recorded with `refused`, and counts too.
 */
export function auditedRead<Result>(
  pool: Pool,
  read: LogRead,
  load: (tx: DataClient) => Promise<Result>,
  refused?: 'channel',
): Promise<Audited<Result>> {
  return transaction(pool, async (tx): Promise<Audited<Result>> => {
    const over = await overLimit(tx, read);
    if (over) return over;
    await record(tx, read, refused ?? null);
    return { limited: false, result: await load(tx) };
  });
}

/**
 * The refusal of a reader already past the limit, recorded as above, or null. Asked before anything is spent on the
 * read; the count of `auditedRead` stays the authority.
 */
export function refusedForLimit(pool: Pool, read: LogRead): Promise<Limited | null> {
  return transaction(pool, (tx) => overLimit(tx, read));
}

// Takes the lock of the reader until the transaction ends.
async function overLimit(tx: DataClient, read: LogRead): Promise<Limited | null> {
  const { guildId, readerId } = read;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('log-read:' || $1 || ':' || $2, 0))`, [
    guildId,
    readerId,
  ]);
  const { rows } = await tx.query<{ reads: number; told: boolean | null }>(
    `SELECT count(*) FILTER (WHERE reason IS DISTINCT FROM $4)::int AS reads, bool_or(reason = $4) AS told
       FROM empirebot.audit_event
      WHERE guild_id = $1 AND actor_id = $2 AND actor_kind = 'member' AND action = $3
        AND at > now() - interval '10 minutes'`,
    [guildId, readerId, ACTION, LIMIT_REASON],
  );
  const [{ reads, told } = { reads: 0, told: false }] = rows;
  if (reads < LOG_READS) return null;
  // Past the limit one row says so, and no more: a flood of refused commands writes nothing.
  if (!told) await record(tx, read, LIMIT_REASON);
  return { limited: true, first: !told };
}

async function record(tx: DataClient, { guildId, readerId, target }: LogRead, reason: string | null): Promise<void> {
  await tx.query(
    `INSERT INTO empirebot.audit_event
       (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome, reason)
     VALUES ($1, 'member', $2, $3, $4, $5, $6, $7)`,
    [guildId, readerId, ACTION, target.kind, target.id, reason === null ? 'success' : 'denied', reason],
  );
}

// $1 is the server and $2 the time it is now.
const SHOWN = `empirebot.message_log_message x, empirebot.retention_setting r
  WHERE x.guild_id = $1::bigint AND (x.edited_at IS NOT NULL OR x.deleted_at IS NOT NULL)
    AND x.posted_at > $2::timestamptz - make_interval(days => r.message_log_retention_days)`;
const PLACE = `x.channel_id::text AS "channelId", x.parent_channel_id::text AS "parentChannelId"`;

export interface LoggedPlace {
  readonly channelId: string;
  /** The channel a thread belongs to; null outside threads. */
  readonly parentChannelId: string | null;
}

export interface ListedMessage extends LoggedPlace {
  readonly messageId: string;
  readonly authorId: string;
  readonly postedAt: Date;
  readonly editedAt: Date | null;
  readonly deletedAt: Date | null;
  readonly removedByRule: string | null;
}

export interface LoggedMessage extends ListedMessage {
  readonly content: string;
  readonly attachments: number;
  readonly stickers: number;
  readonly forwarded: boolean;
  /** Oldest first. */
  readonly versions: readonly { readonly content: string; readonly replacedAt: string }[];
}

const LISTED = `x.message_id::text AS "messageId", x.author_id::text AS "authorId", ${PLACE},
  x.posted_at AS "postedAt", x.edited_at AS "editedAt", x.deleted_at AS "deletedAt",
  x.removed_by_rule AS "removedByRule"`;

/** Where a message that can be read sits, without reading it. */
export async function findLoggedMessage(
  db: DataClient,
  guildId: string,
  messageId: string,
  now: Date,
): Promise<LoggedPlace | null> {
  const { rows } = await db.query<LoggedPlace & Record<string, unknown>>(
    `SELECT ${PLACE} FROM ${SHOWN} AND x.message_id = $3::bigint`,
    [guildId, now, messageId],
  );
  return rows[0] ?? null;
}

export async function loadLoggedMessage(
  db: DataClient,
  guildId: string,
  messageId: string,
  now: Date,
): Promise<LoggedMessage | null> {
  const { rows } = await db.query<LoggedMessage & Record<string, unknown>>(
    `SELECT ${LISTED}, x.content, x.attachments, x.stickers, x.forwarded,
            (SELECT coalesce(json_agg(json_build_object('content', v.content, 'replacedAt', v.replaced_at)
                                      ORDER BY v.ordinal), '[]'::json)
               FROM empirebot.message_log_version v
              WHERE v.guild_id = x.guild_id AND v.message_id = x.message_id) AS versions
       FROM ${SHOWN} AND x.message_id = $3::bigint`,
    [guildId, now, messageId],
  );
  return rows[0] ?? null;
}

export interface LogFilter {
  readonly authorId?: string | undefined;
  /** A channel with its threads. */
  readonly channelId?: string | undefined;
}

const FILTERED = `${SHOWN} AND ($3::bigint IS NULL OR x.author_id = $3::bigint)
  AND ($4::bigint IS NULL OR x.channel_id = $4::bigint OR x.parent_channel_id = $4::bigint)`;
const filterValues = (guildId: string, { authorId, channelId }: LogFilter, now: Date) => [
  guildId,
  now,
  authorId ?? null,
  channelId ?? null,
];

/** Every channel and thread that holds something to list: what the reader is checked against. */
export async function loggedPlaces(
  db: DataClient,
  guildId: string,
  filter: LogFilter,
  now: Date,
): Promise<LoggedPlace[]> {
  const { rows } = await db.query<LoggedPlace & Record<string, unknown>>(
    `SELECT DISTINCT ${PLACE} FROM ${FILTERED}`,
    filterValues(guildId, filter, now),
  );
  return rows;
}

/** Of the channels and threads given, newest first and without text; the total counts no other. */
export async function listLogged(
  db: DataClient,
  guildId: string,
  { channelIds, ...filter }: LogFilter & { readonly channelIds: readonly string[] },
  { page, size }: { readonly page: number; readonly size: number },
  now: Date,
): Promise<{ readonly total: number; readonly messages: ListedMessage[] }> {
  const where = `${FILTERED} AND x.channel_id = ANY($5::bigint[])`;
  const values = [...filterValues(guildId, filter, now), channelIds];
  const { rows: counted } = await db.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${where}`, values);
  const { rows } = await db.query<ListedMessage & Record<string, unknown>>(
    `SELECT ${LISTED} FROM ${where} ORDER BY x.message_id DESC LIMIT $6 OFFSET $7`,
    [...values, size, (page - 1) * size],
  );
  return { total: counted[0]?.total ?? 0, messages: rows };
}

/** The channels the mirror holds as hidden from the bot: the log does not cover them. */
export async function loadHiddenChannels(db: DataClient, guildId: string): Promise<string[]> {
  const { rows } = await db.query<{ channelId: string }>(
    `SELECT channel_id::text AS "channelId" FROM empirebot.guild_channel
      WHERE guild_id = $1 AND hidden ORDER BY position, channel_id`,
    [guildId],
  );
  return rows.map(({ channelId }) => channelId);
}
