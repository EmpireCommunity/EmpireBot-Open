import type {
  AuditEntry,
  PermissionChanges,
  PermissionSet,
  PermissionSnapshot,
  RoleHolders,
  StaffAudit,
} from '@empirecommunity/bot-contracts';

import { insertStaffActions } from './audit.js';
import type { Client, Pool } from './connection.js';
import { bumpRevision, lockRevision, transaction } from './transaction.js';

/** The grants and command rules of a server, written only against the revision their writer read. */

const STORED = `
  (SELECT coalesce(jsonb_agg(jsonb_build_object('roleId', role_id::text, 'capability', capability, 'effect', effect)
            ORDER BY role_id, capability), '[]')
     FROM empirebot.permission_grant WHERE guild_id = $1) AS grants,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'commandKey', command_key, 'subjectType', subject_type, 'subjectId', subject_id::text,
            'effect', effect, 'cooldownSeconds', cooldown_seconds)
            ORDER BY command_key, subject_type, subject_id), '[]')
     FROM empirebot.command_rule WHERE guild_id = $1) AS "commandRules"`;

export async function loadPermissionSet(
  pool: Pick<Pool, 'query'>,
  guildId: string,
): Promise<PermissionSet & { readonly revision: number }> {
  // One statement: the revision is of the same moment as what it counts.
  const { rows } = await pool.query<PermissionSet & { revision: number }>(
    `SELECT coalesce((SELECT revision FROM empirebot.permission_revision WHERE guild_id = $1), 0) AS revision,
            ${STORED}`,
    [guildId],
  );
  const [set] = rows;
  if (!set) throw new Error('the query of the permission set returned nothing');
  return set;
}

type SnapshotRow = Omit<PermissionSnapshot, 'stored'> & PermissionSet;

/** What a change is judged against beyond the permission set itself. */
export interface SnapshotReads {
  /** Modules whose stored settings are wanted. */
  readonly settingsOf: readonly string[];
  /** Roles whose holders are counted. */
  readonly holdersOf: readonly string[];
}

async function loadSnapshot(
  client: Client,
  guildId: string,
  actorId: string,
  { settingsOf, holdersOf }: SnapshotReads,
): Promise<PermissionSnapshot> {
  const { rows } = await client.query<SnapshotRow>(
    `SELECT g.owner_id::text AS "ownerId",
            (SELECT coalesce(jsonb_agg(jsonb_build_object(
                      'roleId', role_id::text, 'position', position, 'permissions', permissions::text,
                      'managed', managed)), '[]')
               FROM empirebot.guild_role WHERE guild_id = $1) AS roles,
            ARRAY(SELECT channel_id::text FROM empirebot.guild_channel WHERE guild_id = $1) AS "channelIds",
            ARRAY(SELECT role_id::text FROM empirebot.member_role
                   WHERE guild_id = $1 AND user_id = $2) AS "actorRoleIds",
            (SELECT coalesce(jsonb_agg(jsonb_build_object(
                      'moduleId', module_id, 'schemaVersion', schema_version, 'data', data, 'revision', revision)), '[]')
               FROM empirebot.guild_setting WHERE guild_id = $1 AND module_id = ANY($3::text[])) AS settings,
            (SELECT coalesce(jsonb_agg(jsonb_build_object('roleId', role_id::text, 'count', held)), '[]')
               FROM (SELECT role_id, count(*)::int AS held
                       FROM (SELECT role_id, user_id FROM empirebot.member_role
                              WHERE guild_id = $1 AND role_id = ANY($4::bigint[])
                              UNION
                             -- @everyone, which has the id of the server and no row of its own.
                             SELECT guild_id, user_id FROM empirebot.member
                              WHERE guild_id = $1 AND left_at IS NULL AND guild_id = ANY($4::bigint[])) m
                      GROUP BY role_id) h) AS holders,
            ${STORED}
       FROM empirebot.guild g WHERE g.id = $1`,
    [guildId, actorId, settingsOf, holdersOf],
  );
  const [row] = rows;
  if (!row) throw new Error('the mirror does not hold the server');
  const { grants, commandRules, ...rest } = row;
  return { ...rest, stored: { grants, commandRules } };
}

async function apply(client: Client, guildId: string, changes: PermissionChanges): Promise<void> {
  const { removedGrants, savedGrants, removedRules, savedRules } = changes;
  const run = (sql: string, entries: readonly object[]) =>
    entries.length === 0 ? null : client.query(sql, [guildId, JSON.stringify(entries)]);
  await run(
    `DELETE FROM empirebot.permission_grant g
      USING jsonb_to_recordset($2::jsonb) AS e("roleId" bigint, capability text)
      WHERE g.guild_id = $1 AND g.role_id = e."roleId" AND g.capability = e.capability`,
    removedGrants,
  );
  await run(
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
     SELECT $1, "roleId", capability, effect
       FROM jsonb_to_recordset($2::jsonb) AS e("roleId" bigint, capability text, effect text)
     ON CONFLICT (guild_id, role_id, capability) DO UPDATE SET effect = excluded.effect`,
    savedGrants,
  );
  await run(
    `DELETE FROM empirebot.command_rule r
      USING jsonb_to_recordset($2::jsonb) AS e("commandKey" text, "subjectType" text, "subjectId" bigint)
      WHERE r.guild_id = $1 AND r.command_key = e."commandKey" AND r.subject_type = e."subjectType"
        AND r.subject_id = e."subjectId"`,
    removedRules,
  );
  await run(
    `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, effect, cooldown_seconds)
     SELECT $1, "commandKey", "subjectType", "subjectId", effect, "cooldownSeconds"
       FROM jsonb_to_recordset($2::jsonb)
         AS e("commandKey" text, "subjectType" text, "subjectId" bigint, effect text, "cooldownSeconds" integer)
     ON CONFLICT (guild_id, command_key, subject_type, subject_id)
       DO UPDATE SET effect = excluded.effect, cooldown_seconds = excluded.cooldown_seconds`,
    savedRules,
  );
}

/** `refused` is the entry that could not be made, for the record of the attempt. */
export type PermissionPlan<Refusal> =
  | { readonly refusal: Refusal; readonly refused?: AuditEntry; readonly held?: readonly RoleHolders[] }
  | { readonly changes: PermissionChanges; readonly entries: readonly AuditEntry[] };

export type PermissionOutcome<Refusal> =
  | { readonly refusal: Refusal | 'stale'; readonly refused?: AuditEntry; readonly held?: readonly RoleHolders[] }
  | { readonly revision: number };

/**
 * In one transaction: locks the revision, refuses a stale one, asks `plan` what may change, applies it, increments the
 * revision and writes the audit rows. A plan that changes nothing leaves the revision as it is.
 */
export async function changePermissionSet<Refusal>(
  pool: Pool,
  audit: StaffAudit,
  expected: number,
  plan: (snapshot: PermissionSnapshot) => PermissionPlan<Refusal>,
  reads: SnapshotReads = { settingsOf: [], holdersOf: [] },
): Promise<PermissionOutcome<Refusal>> {
  return transaction(pool, async (client) => {
    if ((await lockRevision(client, audit.guildId)) !== expected) return { refusal: 'stale' };
    const planned = plan(await loadSnapshot(client, audit.guildId, audit.actorId, reads));
    if ('refusal' in planned) return planned;
    if (planned.entries.length === 0) return { revision: expected };
    await apply(client, audit.guildId, planned.changes);
    await insertStaffActions(client, audit, planned.entries);
    return { revision: await bumpRevision(client, audit.guildId) };
  });
}
