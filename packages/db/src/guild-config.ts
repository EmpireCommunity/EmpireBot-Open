import type { CooldownFacts, StaffAudit, StoredSetting } from '@empirecommunity/bot-contracts';

import { insertStaffActions } from './audit.js';
import type { Client, Pool } from './connection.js';
import { transaction } from './transaction.js';

/** Module switches, settings and cooldown overrides of a server. */

export async function loadModuleSwitch(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  moduleId: string,
): Promise<boolean> {
  const { rows } = await pool.query<{ enabled: boolean }>(
    'SELECT enabled FROM empirebot.guild_module WHERE guild_id = $1 AND module_id = $2',
    [guildId, moduleId],
  );
  // A module is off until staff turn it on.
  return rows[0]?.enabled === true;
}

/** The roles and channels the mirror holds: what a rule can name and a select menu can show as chosen. */
export async function loadGuildSubjects(
  pool: Pick<Pool, 'query'>,
  guildId: string,
): Promise<{ readonly roleIds: readonly string[]; readonly channelIds: readonly string[] }> {
  const { rows } = await pool.query<{ roleIds: string[]; channelIds: string[] }>(
    `SELECT ARRAY(SELECT role_id::text FROM empirebot.guild_role WHERE guild_id = $1) AS "roleIds",
            ARRAY(SELECT channel_id::text FROM empirebot.guild_channel WHERE guild_id = $1) AS "channelIds"`,
    [guildId],
  );
  return rows[0] ?? { roleIds: [], channelIds: [] };
}

export async function saveModuleSwitch(
  pool: Pool,
  audit: StaffAudit,
  moduleId: string,
  enabled: boolean,
): Promise<void> {
  await transaction(pool, async (client) => {
    await client.query(
      `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled, updated_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (guild_id, module_id) DO UPDATE
         SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now()`,
      [audit.guildId, moduleId, enabled, audit.actorId],
    );
    const entry = { targetKind: 'module', targetId: moduleId, detail: { enabled } } as const;
    await insertStaffActions(client, audit, [entry]);
  });
}

export async function loadSetting(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  moduleId: string,
): Promise<StoredSetting | null> {
  const { rows } = await pool.query<StoredSetting>(
    `SELECT schema_version AS "schemaVersion", data, revision
       FROM empirebot.guild_setting WHERE guild_id = $1 AND module_id = $2`,
    [guildId, moduleId],
  );
  return rows[0] ?? null;
}

export interface NewSetting {
  readonly moduleId: string;
  readonly schemaVersion: number;
  readonly data: unknown;
  /** The revision the writer read, 0 when there was no row; null replaces whatever is there. */
  readonly expected: number | null;
}

async function writeSetting(client: Client, audit: StaffAudit, setting: NewSetting): Promise<number | null> {
  const { moduleId, schemaVersion, data, expected } = setting;
  const values = [audit.guildId, moduleId, schemaVersion, JSON.stringify(data), audit.actorId];
  const update = `schema_version = $3, data = $4, updated_by = $5, updated_at = now(), revision = s.revision + 1`;
  if (expected === null || expected === 0) {
    const conflict = expected === null ? `DO UPDATE SET ${update}` : 'DO NOTHING';
    const { rows } = await client.query<{ revision: number }>(
      `INSERT INTO empirebot.guild_setting AS s (guild_id, module_id, schema_version, data, updated_by)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (guild_id, module_id) ${conflict} RETURNING revision`,
      values,
    );
    return rows[0]?.revision ?? null;
  }
  const { rows } = await client.query<{ revision: number }>(
    `UPDATE empirebot.guild_setting AS s SET ${update}
      WHERE guild_id = $1 AND module_id = $2 AND revision = $6 RETURNING revision`,
    [...values, expected],
  );
  return rows[0]?.revision ?? null;
}

/** What the roles being added to a setting are to the server, read in the transaction that saves them. */
export async function loadRoleStanding(
  client: Client,
  guildId: string,
  roleIds: readonly string[],
  moduleIds: readonly string[],
): Promise<{
  /** Those of them that are granted a capability. */
  readonly granted: readonly string[];
  /** Members who hold any of them. */
  readonly holders: number;
  readonly hiddenChannels: number;
  /** Of `moduleIds`. */
  readonly settings: readonly (StoredSetting & { readonly moduleId: string })[];
}> {
  const { rows } = await client.query<Awaited<ReturnType<typeof loadRoleStanding>>>(
    `SELECT
       ARRAY(SELECT DISTINCT role_id::text FROM empirebot.permission_grant
              WHERE guild_id = $1 AND role_id = ANY($2::bigint[]) AND effect = 'allow') AS granted,
       (SELECT count(*)::int
          FROM (SELECT user_id FROM empirebot.member_role WHERE guild_id = $1 AND role_id = ANY($2::bigint[])
                 UNION
                -- @everyone, which has the id of the server and no row of its own.
                SELECT user_id FROM empirebot.member
                 WHERE guild_id = $1 AND left_at IS NULL AND guild_id = ANY($2::bigint[])) m) AS holders,
       (SELECT count(*)::int FROM empirebot.guild_channel WHERE guild_id = $1 AND hidden) AS "hiddenChannels",
       (SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'moduleId', module_id, 'schemaVersion', schema_version, 'data', data, 'revision', revision)), '[]')
          FROM empirebot.guild_setting WHERE guild_id = $1 AND module_id = ANY($3::text[])) AS settings`,
    [guildId, roleIds, moduleIds],
  );
  const [standing] = rows;
  if (!standing) throw new Error('the query of the roles returned nothing');
  return standing;
}

/**
 * The new revision, or null when nothing changes: the writer's revision was stale, or `before`, run first in the same
 * transaction, returned null. What it returns is added to the detail of the audit row.
 */
export async function saveSetting(
  pool: Pool,
  audit: StaffAudit,
  setting: NewSetting,
  before: (client: Client) => Promise<Readonly<Record<string, number>> | null> = async () => ({}),
  /** What stands or falls with the setting; runs once it is written. */
  after: (client: Client) => Promise<void> = async () => undefined,
): Promise<number | null> {
  return transaction(pool, async (client) => {
    const detail = await before(client);
    if (detail === null) return null;
    const revision = await writeSetting(client, audit, setting);
    if (revision === null) return null;
    const entry = { targetKind: 'module', targetId: setting.moduleId, detail: { revision, ...detail } } as const;
    await insertStaffActions(client, audit, [entry]);
    await after(client);
    return revision;
  });
}

/** `channelId` is the channel whose category counts: for a thread, its parent. */
export async function loadCooldownFacts(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  command: string,
  channelId: string | null,
): Promise<CooldownFacts> {
  const { rows } = await pool.query<CooldownFacts>(
    `SELECT
       (SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'subjectType', subject_type, 'subjectId', subject_id::text, 'seconds', cooldown_seconds)), '[]')
          FROM empirebot.command_rule
         WHERE guild_id = $1 AND command_key = $2 AND cooldown_seconds IS NOT NULL) AS overrides,
       (SELECT parent_id::text FROM empirebot.guild_channel
         WHERE guild_id = $1 AND channel_id = $3::bigint) AS "categoryId"`,
    [guildId, command, channelId],
  );
  const [facts] = rows;
  if (!facts) throw new Error('the query of the cooldown returned nothing');
  return facts;
}
