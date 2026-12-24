import type { StaffAudit } from '@empirecommunity/bot-contracts';

import { insertStaffActions } from './audit.js';
import type { Pool } from './connection.js';
import { transaction } from './transaction.js';

/** Staff suspensions (docs/contracts/moderation.md, "Limit and suspension"). */

/** A suspension, or the owner's refusal over the limit, whose alert is not done. */
export interface PendingSuspension {
  readonly guildId: string;
  readonly userId: string;
  readonly ownerId: string;
  /** False for the row of an owner's refusal. */
  readonly suspends: boolean;
  /** As the database holds it: it names this suspension and not a later one of the same person. */
  readonly suspendedAt: string;
}

/** Those of the servers the bot is in. A lifted one is no longer told: the owner lifted it. */
export async function loadUnannouncedSuspensions(pool: Pick<Pool, 'query'>): Promise<PendingSuspension[]> {
  const { rows } = await pool.query<PendingSuspension>(
    `SELECT s.guild_id::text AS "guildId", s.user_id::text AS "userId", g.owner_id::text AS "ownerId",
            s.suspends, s.suspended_at::text AS "suspendedAt"
       FROM empirebot.staff_suspension s
       JOIN empirebot.guild g ON g.id = s.guild_id AND g.left_at IS NULL
      WHERE s.announced_at IS NULL AND s.lifted_at IS NULL
      ORDER BY s.suspended_at`,
  );
  return rows;
}

export async function markSuspensionAnnounced(
  pool: Pick<Pool, 'query'>,
  { guildId, userId, suspendedAt }: PendingSuspension,
): Promise<void> {
  await pool.query(
    `UPDATE empirebot.staff_suspension SET announced_at = now()
      WHERE guild_id = $1 AND user_id = $2 AND suspended_at = $3::timestamptz`,
    [guildId, userId, suspendedAt],
  );
}

/** Null when the mirror does not hold the server. */
export async function loadServerOwner(pool: Pick<Pool, 'query'>, guildId: string): Promise<string | null> {
  const { rows } = await pool.query<{ ownerId: string }>(
    'SELECT owner_id::text AS "ownerId" FROM empirebot.guild WHERE id = $1',
    [guildId],
  );
  return rows[0]?.ownerId ?? null;
}

/** Lifts a suspension that stands, with its audit row. Says whether there was one: a row that suspends nothing is none. */
export async function liftSuspension(pool: Pool, audit: StaffAudit, userId: string): Promise<boolean> {
  return transaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE empirebot.staff_suspension SET lifted_at = now(), lifted_by = $3
        WHERE guild_id = $1 AND user_id = $2 AND lifted_at IS NULL AND suspends`,
      [audit.guildId, userId, audit.actorId],
    );
    if (rowCount !== 1) return false;
    const entry = { targetKind: 'member', targetId: userId, detail: { change: 'suspension_lifted' } } as const;
    await insertStaffActions(client, audit, [entry]);
    return true;
  });
}
