import { sampleMigrations, sharedMigrations } from '@empirecommunity/bot-db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestDatabase, runMigrate, type TestDatabase, type TestRole } from './testkit/database.testkit.js';

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { series: [sharedMigrations, sampleMigrations] });
  await database.pool('postgres').query("INSERT INTO empirebot.guild (id, name, owner_id) VALUES (1, 'g', 10)");
});
afterAll(() => database.drop());

const run = (role: TestRole, sql: string) => database.pool(role).query(sql);
const refused = (role: TestRole, sql: string) => expect(run(role, sql)).rejects.toMatchObject({ code: '42501' });

const TABLES = [
  'guild',
  'guild_role',
  'guild_channel',
  'guild_sync',
  'member',
  'member_role',
  'audit_event',
  'change_notice',
  'guild_module',
  'guild_setting',
  'permission_grant',
  'command_rule',
  'guild_alert_channel',
  'member_block',
  'staff_verification',
  'schema_migration',
  'retention_setting',
  'permission_revision',
  'privacy_request',
  'deletion_tombstone',
  'sample_greeting',
  'staff_suspension',
  'moderation_case',
  'moderation_counter',
  'message_log_message',
  'message_log_version',
  'automod_state',
];

// docs/contracts/runtime.md, "Database roles": S select, I insert, U update, D delete. Until the panel is built web
// keeps only what the verification page uses.
const MIRROR = { bot: 'SIUD', web: 'S' };
const CONFIGURATION = { bot: 'SIUD', web: '' };
const RIGHTS: Record<string, { bot: string; web: string }> = {
  // bot writes guild by column only, never purge_after: see COLUMN_RIGHTS. It removes no server: purge_audit does.
  guild: { bot: 'S', web: 'S' },
  guild_role: MIRROR,
  guild_channel: { bot: 'SIUD', web: '' },
  guild_sync: MIRROR,
  member: MIRROR,
  member_role: MIRROR,
  audit_event: { bot: 'S', web: '' },
  change_notice: { bot: 'SD', web: '' },
  guild_module: CONFIGURATION,
  guild_setting: CONFIGURATION,
  permission_grant: { bot: 'SIUD', web: 'S' },
  command_rule: CONFIGURATION,
  guild_alert_channel: CONFIGURATION,
  member_block: { bot: 'SIUD', web: '' },
  staff_suspension: { bot: 'SIUD', web: '' },
  moderation_case: { bot: 'SIUD', web: '' },
  moderation_counter: { bot: 'SIUD', web: '' },
  message_log_message: { bot: 'SIUD', web: '' },
  message_log_version: { bot: 'SIUD', web: '' },
  automod_state: { bot: 'SIUD', web: '' },
  // web inserts by column only, never the date: see COLUMN_RIGHTS.
  staff_verification: { bot: 'SD', web: 'SD' },
  schema_migration: { bot: '', web: '' },
  retention_setting: { bot: 'S', web: '' },
  permission_revision: { bot: 'SIUD', web: '' },
  privacy_request: { bot: 'SIUD', web: '' },
  deletion_tombstone: { bot: 'SID', web: '' },
  sample_greeting: { bot: 'SIUD', web: '' },
};

// Where the grants on some columns say more than those on the table.
const COLUMN_RIGHTS: Record<string, { bot?: string; web?: string }> = {
  audit_event: { bot: 'SI' },
  guild: { bot: 'SIU' },
  staff_verification: { web: 'SI' },
};

describe('rights of the application roles', () => {
  it('covers every table of the schema', async () => {
    const { rows } = await run('postgres', "SELECT tablename FROM pg_tables WHERE schemaname = 'empirebot'");

    expect(rows.map((row) => row.tablename).sort()).toEqual([...TABLES].sort());
  });

  it.each(TABLES)('are exactly those of the contract on %s', async (table) => {
    const privileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
    for (const role of ['bot', 'web'] as const) {
      const { rows } = await database.pool('postgres').query(
        `SELECT privilege FROM unnest($1::text[]) AS privilege
          WHERE has_table_privilege($2, $3, privilege)`,
        [privileges, `empirebot_${role}`, `empirebot.${table}`],
      );
      const held = rows.map((row) => (row.privilege === 'SELECT' ? 'S' : row.privilege[0])).join('');

      expect({ role, held }).toEqual({ role, held: RIGHTS[table]?.[role] });
    }
  });

  // A grant on some columns only does not show in has_table_privilege.
  it.each(TABLES)('hold no column grant beyond the contract on %s', async (table) => {
    for (const role of ['bot', 'web'] as const) {
      const { rows } = await database.pool('postgres').query(
        `SELECT privilege FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) AS privilege
          WHERE has_any_column_privilege($1, $2, privilege)`,
        [`empirebot_${role}`, `empirebot.${table}`],
      );
      const held = rows.map((row) => (row.privilege === 'SELECT' ? 'S' : row.privilege[0])).join('');
      const expected = COLUMN_RIGHTS[table]?.[role] ?? (RIGHTS[table]?.[role] ?? '').replace('D', '');

      expect({ role, held }).toEqual({ role, held: expected });
    }
  });

  it.each(['empirebot_bot', 'empirebot_web'] as const)(
    'refuse %s an audit row that says the database made it',
    async (role) => {
      const insert = `INSERT INTO empirebot.audit_event (guild_id, actor_kind, action, outcome)
                      VALUES (1, 'database', 'permission_grant.insert', 'success')`;

      await refused(role, insert);
    },
  );

  it('keep the notice function from recording another table', async () => {
    await run(
      'postgres',
      `SET ROLE empirebot_owner;
       CREATE TABLE empirebot.other (guild_id bigint);
       CREATE TRIGGER record_notice AFTER INSERT ON empirebot.other
         FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_notice();
       RESET ROLE`,
    );
    try {
      await expect(run('postgres', 'INSERT INTO empirebot.other VALUES (1)')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await run('postgres', 'DROP TABLE empirebot.other');
    }
  });

  it.each(['empirebot_bot', 'empirebot_web'] as const)('give %s no way to change the structure', async (role) => {
    await refused(role, 'CREATE TABLE empirebot.own (id int)');
    await refused(role, 'CREATE TABLE public.own (id int)');
    await refused(role, 'CREATE TEMPORARY TABLE own (id int)');
    await refused(role, 'CREATE SCHEMA own');
    await refused(role, 'TRUNCATE empirebot.guild_module');
    await refused(role, 'ALTER TABLE empirebot.guild_module DISABLE TRIGGER record_audit');
    await refused(role, 'SET session_replication_role = replica');
    await refused(role, `SET ROLE empirebot_owner`);
  });

  it('let bot add audit rows without writing id, producer or at, and never change them', async () => {
    const role = 'empirebot_bot';
    const columns = 'guild_id, actor_kind, action, outcome';
    const values = "1, 'member', 'test.action', 'success'";

    // The identity column needs no right on its sequence.
    await run(role, `INSERT INTO empirebot.audit_event (${columns}) VALUES (${values})`);
    const { rows } = await run(role, "SELECT producer FROM empirebot.audit_event WHERE action = 'test.action'");
    expect(rows.map((row) => row.producer)).toContain(role);

    await refused(role, `INSERT INTO empirebot.audit_event (${columns}, producer) VALUES (${values}, 'x')`);
    await refused(role, `INSERT INTO empirebot.audit_event (${columns}, at) VALUES (${values}, now())`);
    await refused(
      role,
      `INSERT INTO empirebot.audit_event (id, ${columns}) OVERRIDING SYSTEM VALUE VALUES (999, ${values})`,
    );
    await refused(role, "UPDATE empirebot.audit_event SET reason = 'x'");
    await refused(role, 'DELETE FROM empirebot.audit_event');
    await refused(
      role,
      "INSERT INTO empirebot.change_notice (guild_id, table_name, operation, key, db_role) VALUES (1,'a','b','{}','c')",
    );
  });

  it('let nobody but the owner execute or attach the recording functions', async () => {
    for (const role of ['empirebot_bot', 'empirebot_web']) {
      for (const name of ['record_change_notice()', 'record_change_audit()', 'refuse_forged_audit()']) {
        const { rows } = await database
          .pool('postgres')
          .query('SELECT has_function_privilege($1, $2, $3) AS allowed', [role, `empirebot.${name}`, 'EXECUTE']);
        expect(rows[0].allowed).toBe(false);
      }
    }
    const { rows } = await run(
      'postgres',
      `SELECT proname, prosecdef, proconfig FROM pg_proc WHERE pronamespace = 'empirebot'::regnamespace`,
    );
    const definers = rows.filter((row) => row.prosecdef).map((row) => row.proname);
    expect(definers.sort()).toEqual(['pseudonymize_audit', 'purge_audit', 'record_change_notice']);
    for (const row of rows) expect(row.proconfig).toEqual(['search_path=pg_catalog, pg_temp']);
  });

  it('leave a new table without a grant unreachable', async () => {
    await run('postgres', 'SET ROLE empirebot_owner; CREATE TABLE empirebot.ungranted (id int); RESET ROLE');
    try {
      await refused('empirebot_bot', 'SELECT * FROM empirebot.ungranted');
      await refused('empirebot_web', 'SELECT * FROM empirebot.ungranted');
    } finally {
      await run('postgres', 'DROP TABLE empirebot.ungranted');
    }
  });
});

describe('the permission revision', () => {
  const ROW = 'empirebot.permission_revision';
  beforeAll(async () => {
    await run('postgres', "INSERT INTO empirebot.guild (id, name, owner_id) VALUES (900, 'g', 1), (901, 'h', 1)");
    await run('postgres', `INSERT INTO ${ROW} (guild_id) VALUES (900)`);
    await run('postgres', `UPDATE ${ROW} SET revision = revision + 1 WHERE guild_id = 900`);
  });
  afterAll(async () => {
    await run('postgres', `DELETE FROM ${ROW} WHERE guild_id IN (900, 901)`);
    await run('postgres', 'DELETE FROM empirebot.guild WHERE id IN (900, 901)');
  });

  // A writer is refused when the revision moved: whoever can move it back revives what someone read before.
  it.each([
    ['lower it', `UPDATE ${ROW} SET revision = 0 WHERE guild_id = 900`],
    ['jump ahead, which could exhaust it', `UPDATE ${ROW} SET revision = 2147483647 WHERE guild_id = 900`],
    ['move the row to another server', `UPDATE ${ROW} SET guild_id = 901 WHERE guild_id = 900`],
    ['create it already advanced', `INSERT INTO ${ROW} (guild_id, revision) VALUES (901, 7)`],
  ])('does not let a writer %s', async (_, sql) => {
    await expect(run('empirebot_bot', sql)).rejects.toMatchObject({ code: '23000' });
  });

  it('lets a writer create it and add one', async () => {
    await run('empirebot_bot', `INSERT INTO ${ROW} (guild_id) VALUES (901)`);
    const next = `UPDATE ${ROW} SET revision = revision + 1 WHERE guild_id = 901 RETURNING revision`;

    expect((await run('empirebot_bot', next)).rows).toEqual([{ revision: 1 }]);
  });
});

describe('change records', () => {
  const records = async () => {
    const audit = await run(
      'postgres',
      "SELECT producer, action, actor_kind, target_id, detail FROM empirebot.audit_event WHERE actor_kind = 'database' ORDER BY id",
    );
    const notices = await run('postgres', 'SELECT table_name, operation, key, db_role FROM empirebot.change_notice ORDER BY id');
    return { audit: audit.rows, notices: notices.rows };
  };
  const clear = () => run('postgres', 'DELETE FROM empirebot.audit_event; DELETE FROM empirebot.change_notice');

  it('are written for a change made with raw SQL, naming the role that made it', async () => {
    await clear();

    await run('postgres', "INSERT INTO empirebot.permission_grant VALUES (1, 55, 'core.setup', 'allow')");

    const { audit, notices } = await records();
    expect(audit).toEqual([
      {
        producer: 'postgres',
        action: 'permission_grant.insert',
        actor_kind: 'database',
        target_id: '55',
        detail: { key: { roleId: '55', capability: 'core.setup' }, old: null, new: { effect: 'allow' } },
      },
    ]);
    expect(notices).toEqual([
      {
        table_name: 'permission_grant',
        operation: 'insert',
        key: { roleId: '55', capability: 'core.setup' },
        db_role: 'postgres',
      },
    ]);
  });

  it('hold the names of changed settings, never their values or the author', async () => {
    await run(
      'postgres',
      `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data, updated_by)
       VALUES (1, 'core', 1, '{"locale": "secretvalue", "kept": 1}', 424242)`,
    );
    await clear();

    await run(
      'empirebot_bot',
      `UPDATE empirebot.guild_setting
          SET data = '{"locale": "othervalue", "kept": 1}', revision = 2, updated_by = 434343`,
    );

    const { audit, notices } = await records();
    const detail = { key: { moduleId: 'core' }, revision: 2, schemaVersion: 1, changedKeys: ['locale'] };
    expect(audit[0]?.detail).toEqual(detail);
    expect(notices[0]?.key).toEqual({ moduleId: 'core', changedKeys: ['locale'] });
    expect(JSON.stringify([audit, notices])).not.toMatch(/secretvalue|othervalue|424242|434343/);
  });

  describe('of a setting say when its schema version changed', () => {
    const insert = (version: number) =>
      run(
        'empirebot_bot',
        `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data)
         VALUES (1, 'sample', ${version}, '{}')`,
      );
    const remove = () => run('empirebot_bot', "DELETE FROM empirebot.guild_setting WHERE module_id = 'sample'");
    const marked = async () =>
      (await records()).notices.map(({ operation, key }) => [operation, (key as { versionChanged?: boolean }).versionChanged]);

    it('in an update, also when a key changed with it', async () => {
      await insert(1);
      await clear();

      await run(
        'empirebot_bot',
        `UPDATE empirebot.guild_setting SET schema_version = 2, data = '{"a": 1}' WHERE module_id = 'sample'`,
      );

      expect(await marked()).toEqual([['update', true]]);
      await remove();
    });

    // The posted notices are gone by then: the comparison is with the audit record of the removal.
    it.each([
      ['another', 2, true],
      ['the same', 1, undefined],
    ])('in a row removed and written again with %s version, after the notices were posted', async (_, version, mark) => {
      await run('postgres', "DELETE FROM empirebot.audit_event WHERE target_id = 'sample'");
      await insert(1);
      await remove();
      await run('postgres', 'DELETE FROM empirebot.change_notice');

      await insert(version);

      expect(await marked()).toEqual([['insert', mark]]);
      await remove();
    });
  });

  it('are not written for an update that changes nothing or only the author', async () => {
    await run('empirebot_bot', "INSERT INTO empirebot.guild_module VALUES (1, 'sample', true, 424242)");
    await clear();

    await run('empirebot_bot', 'UPDATE empirebot.guild_module SET enabled = enabled');
    await run('empirebot_bot', 'UPDATE empirebot.guild_module SET updated_by = NULL, updated_at = now()');

    expect(await records()).toEqual({ audit: [], notices: [] });
  });

  it('are written for command rules and deletions', async () => {
    await run('postgres', "INSERT INTO empirebot.command_rule VALUES (1, 'sample.ping', 'channel', 7, 'deny', 5)");
    await clear();

    await run('postgres', 'DELETE FROM empirebot.command_rule');

    const { audit, notices } = await records();
    expect(audit[0]?.detail).toMatchObject({ old: { effect: 'deny', cooldown_seconds: 5 }, new: null });
    expect(notices[0]?.key).toEqual({ commandKey: 'sample.ping', subjectType: 'channel', subjectId: '7' });
  });

  it('cannot be avoided by moving a row to another key or server', async () => {
    await run('postgres', "INSERT INTO empirebot.guild (id, name, owner_id) VALUES (2, 'h', 20) ON CONFLICT DO NOTHING");
    await run('postgres', "INSERT INTO empirebot.permission_grant VALUES (1, 66, 'core.setup', 'allow') ON CONFLICT DO NOTHING");

    for (const change of ['guild_id = 2', 'role_id = 67', "capability = 'core.other'"]) {
      await expect(
        run('postgres', `UPDATE empirebot.permission_grant SET ${change} WHERE role_id = 66`),
      ).rejects.toMatchObject({ code: '23000' });
    }
  });

  it('reach the real tables even with temporary tables of the same names in the session', async () => {
    await clear();
    const client = await database.pool('postgres').connect();
    try {
      await client.query('SET ROLE empirebot_owner');
      await client.query('CREATE TEMPORARY TABLE audit_event (LIKE empirebot.audit_event INCLUDING ALL)');
      await client.query('CREATE TEMPORARY TABLE change_notice (LIKE empirebot.change_notice INCLUDING ALL)');
      await client.query('SET search_path = pg_temp, empirebot');

      await client.query("INSERT INTO empirebot.guild_module VALUES (1, 'shadow', true)");

      const shadow = await client.query('SELECT count(*)::int AS rows FROM pg_temp.change_notice');
      expect(shadow.rows[0].rows).toBe(0);
    } finally {
      client.release(true);
    }
    const { audit, notices } = await records();
    expect([audit.length, notices.length]).toEqual([1, 1]);
  });
});
