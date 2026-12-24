import type { LocaleFacts, MemberPreferences, StaffAudit } from '@empirecommunity/bot-contracts';

import { insertStaffActions } from './audit.js';
import type { Pool } from './connection.js';
import { transaction } from './transaction.js';

/** The block of a member and what they chose for the bot's replies. */

export async function isMemberBlocked(pool: Pick<Pool, 'query'>, guildId: string, userId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM empirebot.member_block
      WHERE guild_id = $1 AND user_id = $2 AND (expires_at IS NULL OR expires_at > now())`,
    [guildId, userId],
  );
  return rowCount === 1;
}

/** Which of these members are blocked from the bot now. */
export async function loadBlockedMembers(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  userIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const { rows } = await pool.query<{ user_id: string }>(
    `SELECT user_id FROM empirebot.member_block
      WHERE guild_id = $1 AND user_id = ANY($2) AND (expires_at IS NULL OR expires_at > now())`,
    [guildId, userIds],
  );
  return new Set(rows.map((row) => row.user_id));
}

export interface NewBlock {
  readonly userId: string;
  readonly reason: string;
  readonly expiresAt: Date | null;
}

/** Replaces an older block of the same member. */
export async function saveMemberBlock(pool: Pool, audit: StaffAudit, block: NewBlock): Promise<void> {
  const { userId, reason, expiresAt } = block;
  await transaction(pool, async (client) => {
    await client.query(
      `INSERT INTO empirebot.member_block (guild_id, user_id, reason, author_id, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (guild_id, user_id) DO UPDATE
         SET reason = excluded.reason, author_id = excluded.author_id, created_at = now(),
             expires_at = excluded.expires_at`,
      [audit.guildId, userId, reason, audit.actorId, expiresAt],
    );
    const detail = { change: 'blocked', expiresAt: expiresAt?.toISOString() ?? null };
    await insertStaffActions(client, audit, [{ targetKind: 'member', targetId: userId, reason, detail }]);
  });
}

/** Says whether there was a block to remove; nothing is recorded when there was none. */
export async function removeMemberBlock(pool: Pool, audit: StaffAudit, userId: string): Promise<boolean> {
  return transaction(pool, async (client) => {
    const { rowCount } = await client.query(
      'DELETE FROM empirebot.member_block WHERE guild_id = $1 AND user_id = $2',
      [audit.guildId, userId],
    );
    if (rowCount !== 1) return false;
    const detail = { change: 'unblocked' };
    await insertStaffActions(client, audit, [{ targetKind: 'member', targetId: userId, detail }]);
    return true;
  });
}

export async function loadLocaleFacts(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  userId: string,
): Promise<LocaleFacts> {
  const { rows } = await pool.query<LocaleFacts>(
    `SELECT m.locale, m.gender,
            (SELECT data FROM empirebot.guild_setting WHERE guild_id = $1 AND module_id = 'core') AS "serverSettings"
       FROM (SELECT) AS one
       LEFT JOIN empirebot.member m ON m.guild_id = $1 AND m.user_id = $2`,
    [guildId, userId],
  );
  return rows[0] ?? { locale: null, gender: null, serverSettings: null };
}

/** The mirror never writes these two columns, and this writes no other. */
export async function saveMemberPreferences(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  userId: string,
  { locale, gender }: MemberPreferences,
): Promise<void> {
  await pool.query(
    `INSERT INTO empirebot.member AS m (guild_id, user_id, locale, gender)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (guild_id, user_id) DO UPDATE
       SET locale = CASE WHEN $5 THEN excluded.locale ELSE m.locale END,
           gender = CASE WHEN $6 THEN excluded.gender ELSE m.gender END`,
    [guildId, userId, locale ?? null, gender ?? null, locale !== undefined, gender !== undefined],
  );
}
