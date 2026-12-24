// Every column of the schema that could hold a person is declared by a module or listed here as one that does not
// (docs/contracts/data.md, "Data hooks"): a new one fails this test until someone says which.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { installedManifests } from '../../apps/bot/src/modules.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createTestDatabase, runMigrate, type TestDatabase } from '../../packages/core/src/testkit/database.testkit.js';
import { sharedMigrations } from '../../packages/db/src/index.js';
import { sampleMigrations } from '../../packages/db/src/sample.js';
import { moderationData } from '../../packages/modules/src/moderation/data.js';

// The moderation module is not installed yet: its tables are declared all the same.
const manifests = [coreManifest, ...installedManifests, { id: 'moderation', data: moderationData }];
const declared = manifests.flatMap(({ data }) => data.fields.map(({ table, column }) => `${table}.${column}`));

// Ids of servers, roles, channels and modules, names of things, codes, and contents that by contract name no member
// (the settings of a module, the detail of an audit row, the key of a change notice).
const NO_PERSON: Readonly<Record<string, readonly string[]>> = {
  guild: ['id', 'name'],
  guild_role: ['guild_id', 'role_id', 'name'],
  guild_channel: ['guild_id', 'channel_id', 'parent_id', 'name', 'overwrites'],
  guild_sync: ['guild_id', 'state'],
  member: ['guild_id'],
  member_role: ['guild_id', 'role_id'],
  audit_event: ['id', 'producer', 'guild_id', 'actor_kind', 'action', 'target_kind', 'outcome', 'detail'],
  change_notice: ['id', 'guild_id', 'table_name', 'operation', 'key', 'db_role'],
  guild_module: ['guild_id', 'module_id'],
  guild_setting: ['guild_id', 'module_id', 'data'],
  permission_grant: ['guild_id', 'role_id', 'capability', 'effect'],
  command_rule: ['guild_id', 'command_key', 'subject_type', 'subject_id', 'effect'],
  guild_alert_channel: ['guild_id', 'channel_id'],
  member_block: ['guild_id'],
  staff_suspension: ['guild_id'],
  moderation_case: ['guild_id', 'kind', 'request_id', 'state', 'closed_as', 'link_origin'],
  moderation_counter: ['guild_id'],
  permission_revision: ['guild_id'],
  privacy_request: ['id', 'guild_id', 'kind', 'status'],
  deletion_tombstone: ['guild_id', 'scope'],
  sample_greeting: ['guild_id'],
  schema_migration: ['series', 'checksum'],
};
const listed = Object.entries(NO_PERSON).flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`));

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { series: [sharedMigrations, sampleMigrations], manifests });
});
afterAll(() => database.drop());

async function columns(): Promise<string[]> {
  const { rows } = await database.pool('postgres').query<{ name: string }>(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = 'empirebot'
        AND (data_type IN ('bigint', 'text', 'character varying', 'json', 'jsonb')
             OR (data_type = 'ARRAY' AND udt_name IN ('_int8', '_text', '_varchar', '_json', '_jsonb')))`,
  );
  return rows.map(({ name }) => name);
}

const unaccounted = async () => (await columns()).filter((name) => !declared.includes(name) && !listed.includes(name));

describe('the schema', () => {
  it('has every such column declared by a module or listed as holding no person', async () => {
    expect(await unaccounted()).toEqual([]);
  });

  it('has every declared and listed column, and none both ways', async () => {
    const found = await columns();

    expect([...declared, ...listed].filter((name) => !found.includes(name))).toEqual([]);
    expect(declared.filter((name) => listed.includes(name))).toEqual([]);
  });

  it.each(['bigint', 'text', 'varchar(20)', 'json', 'jsonb', 'bigint[]', 'text[]', 'varchar[]', 'jsonb[]'])(
    'reports an added %s column',
    async (type) => {
      const owner = database.pool('postgres');
      await owner.query(`ALTER TABLE empirebot.sample_greeting ADD COLUMN added ${type}`);
      try {
        expect(await unaccounted()).toEqual(['sample_greeting.added']);
      } finally {
        await owner.query('ALTER TABLE empirebot.sample_greeting DROP COLUMN added');
      }
    },
  );
});
