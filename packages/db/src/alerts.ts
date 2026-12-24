import type { ChangeNotice, StaffAudit } from '@empirecommunity/bot-contracts';

import { insertStaffActions } from './audit.js';
import type { Pool } from './connection.js';
import { transaction } from './transaction.js';

/** The change notices the triggers leave, and where the alerts of a server go. */

export interface AlertDestination {
  readonly ownerId: string;
  /** Null when none is configured, or the mirror no longer holds the one that is. */
  readonly channelId: string | null;
}

/** Null when the mirror does not hold the server. */
export async function loadAlertDestination(
  pool: Pick<Pool, 'query'>,
  guildId: string,
): Promise<AlertDestination | null> {
  const { rows } = await pool.query<AlertDestination>(
    `SELECT g.owner_id::text AS "ownerId", c.channel_id::text AS "channelId"
       FROM empirebot.guild g
       LEFT JOIN empirebot.guild_alert_channel a ON a.guild_id = g.id
       LEFT JOIN empirebot.guild_channel c ON c.guild_id = g.id AND c.channel_id = a.channel_id
      WHERE g.id = $1`,
    [guildId],
  );
  return rows[0] ?? null;
}

/** The type of a channel of this server, or null when it has no such channel. */
export async function loadChannelType(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  channelId: string,
): Promise<number | null> {
  const { rows } = await pool.query<{ type: number }>(
    'SELECT type FROM empirebot.guild_channel WHERE guild_id = $1 AND channel_id = $2',
    [guildId, channelId],
  );
  return rows[0]?.type ?? null;
}

/**
 * Sets or, with null, removes the alert channel, with its audit row. No trigger records this table, so this row is the
 * only record. Says whether anything changed.
 */
export async function saveAlertChannel(pool: Pool, audit: StaffAudit, channelId: string | null): Promise<boolean> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ previous: string }>(
      'SELECT channel_id::text AS previous FROM empirebot.guild_alert_channel WHERE guild_id = $1 FOR UPDATE',
      [audit.guildId],
    );
    const previous = rows[0]?.previous ?? null;
    if (previous === channelId) return false;
    if (channelId === null) {
      await client.query('DELETE FROM empirebot.guild_alert_channel WHERE guild_id = $1', [audit.guildId]);
    } else {
      await client.query(
        `INSERT INTO empirebot.guild_alert_channel (guild_id, channel_id) VALUES ($1, $2)
         ON CONFLICT (guild_id) DO UPDATE SET channel_id = excluded.channel_id`,
        [audit.guildId, channelId],
      );
    }
    const change = channelId === null ? 'alert_channel_removed' : 'alert_channel_set';
    // One of the two is a channel: they differ.
    const targetId = channelId ?? String(previous);
    const entry = { targetKind: 'channel', targetId, detail: { change, previous } } as const;
    await insertStaffActions(client, audit, [entry]);
    return true;
  });
}

/** The servers the bot is in with notices waiting. */
export async function loadNoticeGuilds(pool: Pick<Pool, 'query'>): Promise<string[]> {
  const { rows } = await pool.query<{ guildId: string }>(
    `SELECT DISTINCT n.guild_id::text AS "guildId"
       FROM empirebot.change_notice n
       JOIN empirebot.guild g ON g.id = n.guild_id AND g.left_at IS NULL`,
  );
  return rows.map(({ guildId }) => guildId);
}

/** The servers of these the bot is still in. */
export async function loadActiveGuilds(pool: Pick<Pool, 'query'>, guildIds: readonly string[]): Promise<string[]> {
  if (guildIds.length === 0) return [];
  const { rows } = await pool.query<{ guildId: string }>(
    'SELECT id::text AS "guildId" FROM empirebot.guild WHERE id = ANY($1::bigint[]) AND left_at IS NULL',
    [guildIds],
  );
  return rows.map(({ guildId }) => guildId);
}

/**
 * For each table, what a notice about an identifier is counted under. An empty list is not announced; an identifier that
 * is absent is one nobody declares, which is. Of a module's settings the list holds the announced keys.
 */
export type DeclaredNames = Readonly<
  Record<'permission_grant' | 'command_rule' | 'guild_module' | 'guild_setting', Readonly<Record<string, readonly string[]>>>
>;

/** A notice that is announced. */
export interface WaitingNotice extends ChangeNotice {
  /** The declared names it is counted under; null for what nobody declares. */
  readonly names: readonly string[] | null;
  /** Older than a notice is kept. */
  readonly expired: boolean;
}

export interface NoticeCount {
  readonly name: string | null;
  readonly dbRole: string;
  readonly count: number;
}

export interface CountedNotices {
  /** Notices, not names: one can be counted under several. */
  readonly total: number;
  readonly groups: readonly NoticeCount[];
}

/**
 * Whose notices, by what rule. A changed schema version of a setting counts whatever else changed, and so does, from
 * any role but `botRole`, a setting created or removed, or rewritten without a change of keys.
 */
export interface NoticeScope {
  readonly guildId: string;
  readonly declared: DeclaredNames;
  readonly botRole: string;
}

// Read and dropped this many at a time, so that no statement and no list grows with what was written.
const CHUNK = 1000;
/** Chunks of what is not announced dropped in one round. It never stands in front of the rest. */
const ORDINARY_CHUNKS = 100;

// Every notice of one server ($1) after an id ($2) with the names it is counted under ($3 DeclaredNames, $4 bot's role).
const JUDGED = `
  SELECT n.id, n.table_name, n.operation, n.key, n.db_role, n.at, j.names
    FROM empirebot.change_notice n
   CROSS JOIN LATERAL (
     SELECT $3::jsonb -> n.table_name -> (n.key ->> CASE n.table_name
              WHEN 'permission_grant' THEN 'capability' WHEN 'command_rule' THEN 'commandKey' ELSE 'moduleId' END)
            AS declared
   ) d
   CROSS JOIN LATERAL (
     SELECT CASE
       WHEN d.declared IS NULL OR n.table_name <> 'guild_setting' THEN d.declared
       ELSE (SELECT coalesce(jsonb_agg((n.key ->> 'moduleId') || '.' || a.name), '[]'::jsonb)
               FROM jsonb_array_elements_text(d.declared) AS a (name)
              WHERE (n.key -> 'changedKeys') ? a.name)
         -- The module itself, when the schema version may have changed: it alone decides how the rest is read. The
         -- trigger marks a change of it; other roles than the bot are also counted whenever they may have made one.
         || CASE WHEN n.key -> 'versionChanged' = 'true'::jsonb
                   OR (n.db_role <> $4 AND (n.operation <> 'update' OR (n.key -> 'changedKeys') = '[]'::jsonb))
                 THEN jsonb_build_array(n.key ->> 'moduleId') ELSE '[]'::jsonb END
     END AS names
   ) j
   WHERE n.guild_id = $1 AND n.id > $2`;

const ANNOUNCED = `q.names IS DISTINCT FROM '[]'::jsonb`;
const EXPIRED = `q.at < now() - interval '7 days'`;
const KINDS = {
  ordinary: `q.names = '[]'::jsonb`,
  announced: ANNOUNCED,
  expired: `${ANNOUNCED} AND ${EXPIRED}`,
} as const;

type Row = { name: string | null; dbRole: string; count: number; last: string | null };

// Deletes the notices of a kind, chunk by chunk in the order of their ids, and counts what it deleted.
async function drain(
  client: Pick<Pool, 'query'>,
  { guildId, declared, botRole }: NoticeScope,
  kind: keyof typeof KINDS,
  chunks = Number.MAX_SAFE_INTEGER,
): Promise<CountedNotices> {
  const groups = new Map<string, NoticeCount>();
  let total = 0;
  let after = '0';
  for (let chunk = 0; chunk < chunks; chunk += 1) {
    const { rows } = await client.query<Row>(
      `WITH picked AS (
         SELECT q.* FROM (${JUDGED}) q WHERE ${KINDS[kind]} ORDER BY q.id LIMIT ${CHUNK}
       ), gone AS (
         DELETE FROM empirebot.change_notice WHERE id IN (SELECT id FROM picked)
       )
       SELECT NULL AS name, NULL AS "dbRole", count(*)::int AS count, coalesce(max(id), 0)::text AS last FROM picked
       UNION ALL
       SELECT a.name, p.db_role, count(*)::int, NULL
         FROM picked p
        CROSS JOIN LATERAL (
          SELECT jsonb_array_elements_text(p.names) AS name UNION ALL SELECT NULL WHERE p.names IS NULL
        ) a
        GROUP BY a.name, p.db_role`,
      [guildId, after, JSON.stringify(declared), botRole],
    );
    let taken = 0;
    for (const { name, dbRole, count, last } of rows) {
      if (last !== null) {
        taken = count;
        after = last;
        continue;
      }
      const key = JSON.stringify([name, dbRole]);
      groups.set(key, { name, dbRole, count: count + (groups.get(key)?.count ?? 0) });
    }
    total += taken;
    if (taken < CHUNK) break;
  }
  return { total, groups: [...groups.values()] };
}

export async function deleteOrdinaryNotices(pool: Pick<Pool, 'query'>, scope: NoticeScope): Promise<void> {
  await drain(pool, scope, 'ordinary', ORDINARY_CHUNKS);
}

/** The oldest announced notices. */
export async function loadWaitingNotices(
  pool: Pick<Pool, 'query'>,
  { guildId, declared, botRole }: NoticeScope,
  limit: number,
): Promise<WaitingNotice[]> {
  const { rows } = await pool.query<WaitingNotice>(
    `SELECT q.id::text AS id, q.table_name AS "table", q.operation, q.key, q.db_role AS "dbRole", q.names,
            ${EXPIRED} AS expired
       FROM (${JUDGED}) q WHERE ${ANNOUNCED} ORDER BY q.id LIMIT $5`,
    [guildId, '0', JSON.stringify(declared), botRole, limit],
  );
  return rows;
}

/**
 * Takes every announced notice of a server and hands what they amount to to `announce`. They are deleted if it says it
 * was posted; otherwise only those past 7 days are, and their number is returned. One snapshot, so what is deleted is
 * exactly what was counted, whatever is written meanwhile.
 */
export async function takeWaitingNotices(
  pool: Pool,
  scope: NoticeScope,
  announce: (counted: CountedNotices) => Promise<boolean>,
): Promise<number> {
  return transaction(pool, async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await client.query('SAVEPOINT counted');
    if (await announce(await drain(client, scope, 'announced'))) return 0;
    await client.query('ROLLBACK TO SAVEPOINT counted');
    return (await drain(client, scope, 'expired')).total;
  });
}

export async function deleteNotices(pool: Pick<Pool, 'query'>, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await pool.query('DELETE FROM empirebot.change_notice WHERE id = ANY($1::bigint[])', [ids]);
}

/**
 * Those of a server the bot is no longer in are nobody's to be told of: past 7 days they are dropped without an attempt
 * (docs/contracts/jobs.md, "Change alerts"). The number of each server is returned.
 */
export async function deleteAbandonedNotices(
  pool: Pick<Pool, 'query'>,
): Promise<{ guildId: string; count: number }[]> {
  const { rows } = await pool.query<{ guildId: string; count: number }>(
    `WITH gone AS (
       DELETE FROM empirebot.change_notice n
        WHERE n.at < now() - interval '7 days'
          AND NOT EXISTS (SELECT 1 FROM empirebot.guild g WHERE g.id = n.guild_id AND g.left_at IS NULL)
       RETURNING n.guild_id
     )
     SELECT guild_id::text AS "guildId", count(*)::int AS count FROM gone GROUP BY guild_id`,
  );
  return rows;
}
