import type { Person } from '@empirecommunity/bot-contracts';

import type { Pool } from './connection.js';

/** What joining and roles reads of the mirror, beside what the permission check reads. */

/** Null when the mirror does not know: that counts as still on the rules screening. */
export async function loadMemberPending(pool: Pick<Pool, 'query'>, { guildId, userId }: Person): Promise<boolean | null> {
  const { rows } = await pool.query<{ pending: boolean | null }>(
    'SELECT pending FROM empirebot.member WHERE guild_id = $1 AND user_id = $2 AND left_at IS NULL',
    [guildId, userId],
  );
  return rows[0]?.pending ?? null;
}

export interface ServerRoles {
  readonly ownerId: string;
  readonly roles: readonly {
    readonly roleId: string;
    readonly name: string;
    readonly permissions: string;
    readonly position: number;
    /** An integration's own role, which nobody can give. */
    readonly managed: boolean;
    /** Holds an allow grant of one of the sensitive capabilities. */
    readonly granted: boolean;
  }[];
  /** The bot's own, without @everyone. */
  readonly botRoleIds: readonly string[];
}

export async function loadServerRoles(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  botUserId: string,
  sensitive: readonly string[],
): Promise<ServerRoles | null> {
  const { rows } = await pool.query<ServerRoles>(
    `SELECT g.owner_id::text AS "ownerId",
       (SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'roleId', r.role_id::text, 'name', r.name, 'permissions', r.permissions::text, 'position', r.position,
                 'managed', r.managed,
                 'granted', EXISTS (SELECT 1 FROM empirebot.permission_grant p
                                     WHERE p.guild_id = g.id AND p.role_id = r.role_id AND p.effect = 'allow'
                                       AND p.capability = ANY($3::text[])))), '[]')
          FROM empirebot.guild_role r WHERE r.guild_id = g.id) AS roles,
       ARRAY(SELECT role_id::text FROM empirebot.member_role
              WHERE guild_id = g.id AND user_id = $2) AS "botRoleIds"
       FROM empirebot.guild g WHERE g.id = $1`,
    [guildId, botUserId, sensitive],
  );
  return rows[0] ?? null;
}

/** What a welcome message says of the server. */
export async function loadServerSummary(
  pool: Pick<Pool, 'query'>,
  guildId: string,
): Promise<{ readonly name: string; readonly members: number } | null> {
  const { rows } = await pool.query<{ name: string; members: number }>(
    `SELECT g.name,
            (SELECT count(*)::int FROM empirebot.member WHERE guild_id = g.id AND left_at IS NULL) AS members
       FROM empirebot.guild g WHERE g.id = $1`,
    [guildId],
  );
  return rows[0] ?? null;
}

/** The channels Discord shows the bot only as hidden. */
export async function loadHiddenChannelIds(pool: Pick<Pool, 'query'>, guildId: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT channel_id::text AS id FROM empirebot.guild_channel WHERE guild_id = $1 AND hidden',
    [guildId],
  );
  return rows.map(({ id }) => id);
}
