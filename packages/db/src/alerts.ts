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

/** The oldest first. */
export async function loadNotices(pool: Pick<Pool, 'query'>, guildId: string, limit: number): Promise<ChangeNotice[]> {
  const { rows } = await pool.query<ChangeNotice>(
    `SELECT id::text AS id, table_name AS "table", operation, key, db_role AS "dbRole"
       FROM empirebot.change_notice WHERE guild_id = $1 ORDER BY change_notice.id LIMIT $2`,
    [guildId, limit],
  );
  return rows;
}

export async function deleteNotices(pool: Pick<Pool, 'query'>, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await pool.query('DELETE FROM empirebot.change_notice WHERE id = ANY($1::bigint[])', [ids]);
}

/** A notice is kept at most 7 days (docs/contracts/data.md). */
export async function deleteExpiredNotices(pool: Pick<Pool, 'query'>): Promise<void> {
  await pool.query("DELETE FROM empirebot.change_notice WHERE at < now() - interval '7 days'");
}
