import type { AuthorizationFacts, AuthorizationQuery } from '@empirecommunity/bot-contracts';

import type { Pool } from './connection.js';

// One statement, so that every part is of the same moment. Permissions leave as text: they do not fit a number.
const FACTS = `
SELECT
  (SELECT jsonb_build_object('ownerId', owner_id::text, 'left', left_at IS NOT NULL)
     FROM empirebot.guild WHERE id = $1) AS guild,
  (SELECT jsonb_build_object(
            'synced', synced_at IS NOT NULL,
            'fresh', coalesce(state = 'fresh' AND heartbeat_at > now() - interval '60 seconds', false))
     FROM empirebot.guild_sync WHERE guild_id = $1) AS mirror,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'roleId', role_id::text, 'position', position, 'permissions', permissions::text, 'managed', managed)), '[]')
     FROM empirebot.guild_role WHERE guild_id = $1) AS roles,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'userId', m.user_id::text,
            'roleIds', ARRAY(SELECT r.role_id::text FROM empirebot.member_role r
                              WHERE r.guild_id = m.guild_id AND r.user_id = m.user_id))), '[]')
     FROM empirebot.member m
    WHERE m.guild_id = $1 AND m.user_id = ANY($2::bigint[]) AND m.left_at IS NULL) AS members,
  (SELECT coalesce(jsonb_agg(jsonb_build_object('roleId', role_id::text, 'effect', effect)), '[]')
     FROM empirebot.permission_grant WHERE guild_id = $1 AND capability = $3) AS grants,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'subjectType', subject_type, 'subjectId', subject_id::text, 'effect', effect)), '[]')
     FROM empirebot.command_rule WHERE guild_id = $1 AND command_key = $4) AS rules,
  (SELECT jsonb_build_object('parentId', parent_id::text)
     FROM empirebot.guild_channel WHERE guild_id = $1 AND channel_id = $5::bigint) AS channel,
  (SELECT coalesce(jsonb_agg(o ->> 'allow'), '[]')
     FROM empirebot.guild_channel c, jsonb_array_elements(c.overwrites) o
    WHERE c.guild_id = $1 AND o ->> 'roleId' = $6::text) AS "roleOverwriteAllows",
  (SELECT verified_at FROM empirebot.staff_verification WHERE user_id = $7::bigint) AS "verifiedAt",
  EXISTS (SELECT 1 FROM empirebot.staff_suspension
           WHERE guild_id = $1 AND user_id = $7::bigint AND lifted_at IS NULL AND suspends) AS suspended,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'roleId', role_id::text, 'capability', capability, 'effect', effect)), '[]')
     FROM empirebot.permission_grant
    WHERE guild_id = $1 AND $6::text IS NOT NULL
      AND (capability = ANY($8::text[]) OR capability IN (
            SELECT capability FROM empirebot.permission_grant
             WHERE guild_id = $1 AND role_id = $6::text::bigint AND effect = 'allow'))) AS "roleGrants",
  (EXISTS (SELECT 1 FROM empirebot.permission_grant
            WHERE guild_id = $1 AND role_id = $6::text::bigint AND effect = 'deny')
   OR EXISTS (SELECT 1 FROM empirebot.command_rule
               WHERE guild_id = $1 AND subject_type = 'role' AND subject_id = $6::text::bigint AND effect = 'deny')
   OR EXISTS (SELECT 1 FROM empirebot.guild_channel c, jsonb_array_elements(c.overwrites) o
               WHERE c.guild_id = $1 AND o ->> 'roleId' = $6::text AND o ->> 'deny' <> '0')) AS "roleRestricts",
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'moduleId', module_id, 'schemaVersion', schema_version, 'data', data, 'revision', revision)), '[]')
     FROM empirebot.guild_setting
    WHERE guild_id = $1 AND $6::text IS NOT NULL AND module_id = ANY($9::text[])) AS "powerSettings"`;

type Row = Omit<AuthorizationFacts, 'mirror'> & { readonly mirror: AuthorizationFacts['mirror'] | null };

/** Everything the permission check reads about one request. */
export async function loadAuthorizationFacts(
  pool: Pick<Pool, 'query'>,
  query: AuthorizationQuery,
): Promise<AuthorizationFacts> {
  const { guildId, userIds, capability, command, channelId, roleId, actorId } = query;
  const { powerCapabilities, powerModules } = query;
  const values = [guildId, userIds, capability, command, channelId, roleId, actorId, powerCapabilities, powerModules];
  const { rows } = await pool.query<Row>(FACTS, values);
  const [facts] = rows;
  if (!facts) throw new Error('the query of the permission check returned nothing');
  return { ...facts, mirror: facts.mirror ?? { synced: false, fresh: false } };
}

export interface StaffMemberFacts {
  readonly ownerId: string;
  readonly roleIds: readonly string[];
  readonly roles: AuthorizationFacts['roles'];
  /** The roles granted (`allow`) one of the capabilities asked about. */
  readonly grantedRoleIds: readonly string[];
  readonly suspended: boolean;
  /** The mirror this was read from is not fresh: a role given meanwhile may be missing. */
  readonly mirrorStale?: boolean;
}

const STAFF_MEMBER = `
SELECT owner_id::text AS "ownerId",
  ARRAY(SELECT role_id::text FROM empirebot.member_role WHERE guild_id = $1 AND user_id = $2) AS "roleIds",
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'roleId', role_id::text, 'position', position, 'permissions', permissions::text, 'managed', managed)), '[]')
     FROM empirebot.guild_role WHERE guild_id = $1) AS roles,
  (SELECT coalesce(jsonb_agg(role_id::text), '[]') FROM empirebot.permission_grant
    WHERE guild_id = $1 AND effect = 'allow' AND capability = ANY($3::text[])) AS "grantedRoleIds",
  EXISTS (SELECT 1 FROM empirebot.staff_suspension
           WHERE guild_id = $1 AND user_id = $2 AND lifted_at IS NULL AND suspends) AS suspended,
  NOT EXISTS (SELECT 1 FROM empirebot.guild_sync
               WHERE guild_id = $1 AND synced_at IS NOT NULL AND state = 'fresh'
                 AND heartbeat_at > now() - interval '60 seconds') AS "mirrorStale"
  FROM empirebot.guild WHERE id = $1`;

/** Everything that says whether a member is staff; null for a server nobody knows. */
export async function loadStaffMember(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  userId: string,
  capabilities: readonly string[],
): Promise<StaffMemberFacts | null> {
  const { rows } = await pool.query<StaffMemberFacts>(STAFF_MEMBER, [guildId, userId, [...capabilities]]);
  return rows[0] ?? null;
}
