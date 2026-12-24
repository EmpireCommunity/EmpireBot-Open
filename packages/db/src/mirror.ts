import type {
  LostCommand,
  MemberArrival,
  MirrorChannel,
  MirrorMember,
  MirrorRole,
  MirrorStore,
} from "@empirecommunity/bot-contracts";

import type { Client, Pool } from "./connection.js";
import { bumpRevision, lockRevision, transaction } from "./transaction.js";

/**
 * Called before the gateway login and after every new Identify: events may have been missed, so no server is fresh
 * until it is synchronized again. The times of the last synchronization stay: the panel reads those, not the state.
 */
export async function markMirrorStale(
  pool: Pick<Pool, "query">,
): Promise<void> {
  await pool.query(
    "UPDATE empirebot.guild_sync SET state = 'stale' WHERE state <> 'stale'",
  );
}

async function upsertRoles(
  client: Client,
  guildId: string,
  roles: readonly MirrorRole[],
): Promise<void> {
  await client.query(
    `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions, managed)
     SELECT $1, "roleId", name, position, permissions, managed
       FROM jsonb_to_recordset($2::jsonb)
         AS r("roleId" bigint, name text, position integer, permissions numeric, managed boolean)
     ON CONFLICT (guild_id, role_id) DO UPDATE
       SET name = excluded.name, position = excluded.position, permissions = excluded.permissions,
           managed = excluded.managed`,
    [guildId, JSON.stringify(roles)],
  );
}

async function upsertChannels(
  client: Client,
  guildId: string,
  channels: readonly MirrorChannel[],
): Promise<void> {
  await client.query(
    `INSERT INTO empirebot.guild_channel (guild_id, channel_id, parent_id, type, position, name, hidden, overwrites)
     SELECT $1, "channelId", "parentId", type, position, name, name IS NULL, overwrites
       FROM jsonb_to_recordset($2::jsonb)
         AS c("channelId" bigint, "parentId" bigint, type integer, position integer, name text, overwrites jsonb)
     ON CONFLICT (guild_id, channel_id) DO UPDATE
       SET parent_id = excluded.parent_id, type = excluded.type, position = excluded.position, name = excluded.name,
           hidden = excluded.hidden, overwrites = excluded.overwrites`,
    [guildId, JSON.stringify(channels)],
  );
}

// What goes with a deleted role. Its allow rules stay: they then match nobody, so deleting a role never widens a command
// (docs/contracts/permissions.md, "Command rules"). Grants and command rules record their own audit rows.
const ROLE_ROWS = [
  ["guild_role", "role_id", ""],
  ["member_role", "role_id", ""],
  ["permission_grant", "role_id", ""],
  [
    "command_rule",
    "subject_id",
    "AND subject_type = 'role' AND effect IS DISTINCT FROM 'allow'",
  ],
] as const;

// The commands left with allow rules of which none names something that still exists, among those that named one of
// the just removed. Read after the removal, in its transaction: what was lost before is not reported again.
async function lostCommands(
  client: Client,
  guildId: string,
  subjectType: LostCommand["subjectType"],
  removed: readonly string[],
): Promise<LostCommand[]> {
  if (removed.length === 0) return [];
  const [table, column] =
    subjectType === "role"
      ? ["guild_role", "role_id"]
      : ["guild_channel", "channel_id"];
  const { rows } = await client.query<{
    commandKey: string;
    subjectIds: string[];
  }>(
    `SELECT r.command_key AS "commandKey",
            array_agg(r.subject_id::text ORDER BY r.subject_id) FILTER (WHERE r.subject_id = ANY($3::bigint[]))
              AS "subjectIds"
       FROM empirebot.command_rule r
      WHERE r.guild_id = $1 AND r.subject_type = $2 AND r.effect = 'allow'
      GROUP BY r.command_key
     HAVING bool_or(r.subject_id = ANY($3::bigint[]))
        AND NOT bool_or(EXISTS (SELECT 1 FROM empirebot.${table} s
                                 WHERE s.guild_id = $1 AND s.${column} = r.subject_id))
      ORDER BY r.command_key`,
    [guildId, subjectType, removed],
  );
  return rows.map((row) => ({ ...row, subjectType }));
}

// Removes what names the roles that match: "= $2" for one, "<> ALL($2)" for those not listed. A role that is gone
// changes the permission revision, so that a writer that read it before is refused.
async function removeRoles(
  client: Client,
  guildId: string,
  match: string,
  roles: unknown,
): Promise<LostCommand[]> {
  await lockRevision(client, guildId);
  let removed = 0;
  let gone: string[] = [];
  for (const [table, column, condition] of ROLE_ROWS) {
    const returning =
      table === "guild_role" ? "RETURNING role_id::text AS id" : "";
    const { rowCount, rows } = await client.query<{ id: string }>(
      `DELETE FROM empirebot.${table} WHERE guild_id = $1 AND ${column} ${match} ${condition} ${returning}`,
      [guildId, roles],
    );
    removed += rowCount ?? 0;
    if (table === "guild_role") gone = rows.map(({ id }) => id);
  }
  if (removed > 0) await bumpRevision(client, guildId);
  return lostCommands(client, guildId, "role", gone);
}

async function removeChannels(
  client: Client,
  guildId: string,
  match: string,
  channels: unknown,
) {
  const { rows } = await client.query<{ id: string }>(
    `DELETE FROM empirebot.guild_channel WHERE guild_id = $1 AND channel_id ${match} RETURNING channel_id::text AS id`,
    [guildId, channels],
  );
  return lostCommands(
    client,
    guildId,
    "channel",
    rows.map(({ id }) => id),
  );
}

const MEMBER_ROWS =
  'jsonb_to_recordset($2::jsonb) AS m("userId" bigint, "joinedAt" timestamptz, "roleIds" bigint[], pending boolean, bot boolean)';

// Read before the write, in its transaction: what is new is told once, also across a restart.
async function arrivalsOf(
  client: Client,
  guildId: string,
  members: readonly MirrorMember[],
): Promise<MemberArrival[]> {
  const { rows } = await client.query<
    Omit<MemberArrival, "joinedAt"> & { joinedAt: Date | null }
  >(
    `SELECT m."userId"::text AS "userId", m."joinedAt", m.pending, coalesce(m.bot, false) AS bot,
            CASE WHEN o.user_id IS NULL OR o.left_at IS NOT NULL OR (m."joinedAt" > o.joined_at) IS TRUE THEN 'joined'
                 WHEN o.pending AND NOT m.pending THEN 'screened'
                 WHEN o.pending IS NULL AND NOT m.pending THEN 'learned'
                 ELSE 'joined' END AS kind
       FROM ${MEMBER_ROWS}
       LEFT JOIN empirebot.member o ON o.guild_id = $1 AND o.user_id = m."userId"
      WHERE o.user_id IS NULL OR o.left_at IS NOT NULL OR m."joinedAt" > o.joined_at
         OR (m.pending = false AND o.pending IS DISTINCT FROM false)`,
    [guildId, JSON.stringify(members)],
  );
  return rows.map((row) => ({
    ...row,
    joinedAt: row.joinedAt?.toISOString() ?? null,
  }));
}

const UPSERT_MEMBERS = `INSERT INTO empirebot.member (guild_id, user_id, joined_at, pending)
  SELECT $1, "userId", "joinedAt", pending FROM ${MEMBER_ROWS}
  ON CONFLICT (guild_id, user_id) DO UPDATE
    SET joined_at = coalesce(excluded.joined_at, member.joined_at), left_at = NULL,
        pending = coalesce(excluded.pending, member.pending)`;

// Whoever is not in the list left; the list replaces every mirrored role.
async function replaceMembers(
  client: Client,
  guildId: string,
  members: readonly MirrorMember[],
) {
  const values = [guildId, JSON.stringify(members)];
  const rows = MEMBER_ROWS;
  const arrivals = await arrivalsOf(client, guildId, members);
  await client.query(
    `UPDATE empirebot.member SET left_at = now()
      WHERE guild_id = $1 AND left_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM ${rows} WHERE m."userId" = member.user_id)`,
    values,
  );
  await client.query(UPSERT_MEMBERS, values);
  await client.query("DELETE FROM empirebot.member_role WHERE guild_id = $1", [
    guildId,
  ]);
  await client.query(
    `INSERT INTO empirebot.member_role (guild_id, user_id, role_id)
     SELECT DISTINCT $1::bigint, "userId", unnest("roleIds") FROM ${rows}`,
    values,
  );
  return arrivals;
}

const STALE =
  "UPDATE empirebot.guild_sync SET state = 'stale' WHERE guild_id = ANY($1::bigint[])";

type ServerWrites = Pick<
  MirrorStore,
  | "saveGuild"
  | "updateGuild"
  | "markStale"
  | "markLeft"
  | "markLeftExcept"
  | "heartbeat"
>;
type PartWrites = Omit<MirrorStore, keyof ServerWrites | "markAllStale">;

function saveGuild(pool: Pool): ServerWrites["saveGuild"] {
  return (guild) =>
    transaction(pool, async (client) => {
      await client.query(
        `INSERT INTO empirebot.guild (id, name, owner_id, joined_at, left_at)
         VALUES ($1, $2, $3, coalesce($4::timestamptz, now()), NULL)
         ON CONFLICT (id) DO UPDATE
           SET name = excluded.name, owner_id = excluded.owner_id, joined_at = excluded.joined_at, left_at = NULL`,
        [guild.guildId, guild.name, guild.ownerId, guild.joinedAt],
      );
      const roleIds = guild.roles.map(({ roleId }) => roleId);
      const lostRoles = await removeRoles(
        client,
        guild.guildId,
        "<> ALL($2::bigint[])",
        roleIds,
      );
      await upsertRoles(client, guild.guildId, guild.roles);
      const channelIds = guild.channels.map(({ channelId }) => channelId);
      const lostChannels = await removeChannels(
        client,
        guild.guildId,
        "<> ALL($2::bigint[])",
        channelIds,
      );
      await upsertChannels(client, guild.guildId, guild.channels);
      await client.query(
        `INSERT INTO empirebot.guild_sync (guild_id, state) VALUES ($1, 'syncing')
         ON CONFLICT (guild_id) DO UPDATE SET state = 'syncing'`,
        [guild.guildId],
      );
      return [...lostRoles, ...lostChannels];
    });
}

function serverWrites(pool: Pool): ServerWrites {
  return {
    saveGuild: saveGuild(pool),
    async updateGuild(guildId, { name, ownerId }) {
      await pool.query(
        "UPDATE empirebot.guild SET name = $2, owner_id = $3 WHERE id = $1",
        [guildId, name, ownerId],
      );
    },
    async markStale(guildId) {
      await pool.query(STALE, [[guildId]]);
    },
    markLeft: (guildId) =>
      transaction(pool, async (client) => {
        await client.query(
          "UPDATE empirebot.guild SET left_at = now() WHERE id = $1 AND left_at IS NULL",
          [guildId],
        );
        await client.query(STALE, [[guildId]]);
      }),
    markLeftExcept: (guildIds, shard) =>
      transaction(pool, async (client) => {
        // The shard of a server comes from its id (Discord's formula).
        const { rows } = await client.query<{ id: string }>(
          `UPDATE empirebot.guild SET left_at = now()
            WHERE left_at IS NULL AND id <> ALL($1::bigint[]) AND (id >> 22) % $2 = $3
           RETURNING id`,
          [guildIds, shard.count, shard.id],
        );
        await client.query(STALE, [rows.map(({ id }) => id)]);
      }),
    async heartbeat(guildIds) {
      await pool.query(
        `UPDATE empirebot.guild_sync
            SET heartbeat_at = now(), fresh_at = CASE WHEN state = 'fresh' THEN now() ELSE fresh_at END
          WHERE guild_id = ANY($1::bigint[])`,
        [guildIds],
      );
    },
  };
}

function partWrites(pool: Pool): PartWrites {
  return {
    saveRole: (guildId, role) =>
      transaction(pool, (client) => upsertRoles(client, guildId, [role])),
    deleteRole: (guildId, roleId) =>
      transaction(pool, (client) =>
        removeRoles(client, guildId, "= $2", roleId),
      ),
    saveChannel: (guildId, channel) =>
      transaction(pool, (client) => upsertChannels(client, guildId, [channel])),
    deleteChannel: (guildId, channelId) =>
      transaction(pool, (client) =>
        removeChannels(client, guildId, "= $2", channelId),
      ),
    saveMember: (guildId, member) =>
      transaction(pool, async (client) => {
        const { userId, roleIds } = member;
        const [arrival = null] = await arrivalsOf(client, guildId, [member]);
        await client.query(UPSERT_MEMBERS, [guildId, JSON.stringify([member])]);
        await client.query(
          "DELETE FROM empirebot.member_role WHERE guild_id = $1 AND user_id = $2",
          [guildId, userId],
        );
        await client.query(
          `INSERT INTO empirebot.member_role (guild_id, user_id, role_id)
           SELECT DISTINCT $1::bigint, $2::bigint, unnest($3::bigint[])`,
          [guildId, userId, roleIds],
        );
        return arrival;
      }),
    removeMember: (guildId, userId) =>
      transaction(pool, async (client) => {
        const { rows } = await client.query<{ pending: boolean | null }>(
          `UPDATE empirebot.member SET left_at = now() WHERE guild_id = $1 AND user_id = $2 AND left_at IS NULL
           RETURNING pending`,
          [guildId, userId],
        );
        await client.query(
          "DELETE FROM empirebot.member_role WHERE guild_id = $1 AND user_id = $2",
          [guildId, userId],
        );
        return rows[0] ?? null;
      }),
    saveMemberList: (guildId, members) =>
      transaction(pool, async (client) => {
        const arrivals = await replaceMembers(client, guildId, members);
        // Last, so that the row the heartbeat writes is locked as briefly as possible.
        await client.query(
          `UPDATE empirebot.guild_sync SET state = 'fresh', synced_at = now(), heartbeat_at = now(), fresh_at = now()
            WHERE guild_id = $1`,
          [guildId],
        );
        return arrivals;
      }),
  };
}

export function createMirrorStore(pool: Pool): MirrorStore {
  return {
    markAllStale: () => markMirrorStale(pool),
    ...serverWrites(pool),
    ...partWrites(pool),
  };
}
