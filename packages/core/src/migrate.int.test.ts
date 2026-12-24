import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  assertApplicationRole,
  createPool,
  ElevatedRoleError,
  runMigrations,
  sampleMigrations,
  sharedMigrations,
  withOwnerSession,
} from '@empirecommunity/bot-db';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openApplicationDatabase } from './runtime.js';
import { Secret } from './secret.js';
import { createTestDatabase, runMigrate, silentLogger, type TestDatabase, type TestRole } from './testkit/database.testkit.js';

const folders: string[] = [];
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

let database: TestDatabase;
beforeEach(async () => {
  database = await createTestDatabase();
});
afterEach(() => database.drop());

/** The shipped migrations in a folder the test may change. */
const SHIPPED = [
  { series: 'shared', number: 1 },
  { series: 'shared', number: 2 },
  { series: 'shared', number: 3 },
  { series: 'shared', number: 4 },
  { series: 'shared', number: 5 },
  { series: 'shared', number: 6 },
  { series: 'shared', number: 7 },
  { series: 'shared', number: 8 },
  { series: 'shared', number: 9 },
  { series: 'shared', number: 10 },
  { series: 'shared', number: 11 },
];

function copyOfShared() {
  const directory = mkdtempSync(path.join(tmpdir(), 'series-test-'));
  folders.push(directory);
  // The .sql files, as the runner reads them: the folder also holds the series of the sample module.
  for (const file of readdirSync(sharedMigrations.directory).filter((name) => name.endsWith('.sql'))) {
    copyFileSync(path.join(sharedMigrations.directory, file), path.join(directory, file));
  }
  return { directory, series: [{ name: 'shared', directory }] };
}

const history = async () =>
  (await database.pool('postgres').query('SELECT series, number FROM empirebot.schema_migration ORDER BY 1, 2')).rows;

const tableExists = async (name: string) =>
  (await database.pool('postgres').query('SELECT to_regclass($1) IS NOT NULL AS found', [name])).rows[0].found;

describe('migrate against PostgreSQL', () => {
  it('migrates an empty database, with everything owned by the owner role, and runs again as a no-op', async () => {
    await runMigrate(database);
    await runMigrate(database);

    const { rows } = await database.pool('postgres').query(
      `SELECT DISTINCT n.nspname || ':' || pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('empirebot', 'empirebot_jobs') ORDER BY 1`,
    );
    expect(rows.map((row) => row.owner)).toEqual(['empirebot:empirebot_owner', 'empirebot_jobs:empirebot_owner']);
    expect(await history()).toEqual(SHIPPED);
  });

  it('adds member data to a database at 0004 that holds data, and keeps it', async () => {
    const { directory, series } = copyOfShared();
    const later = [
      '0005_member_data.sql',
      '0006_web_rights_until_panel.sql',
      '0007_staff_suspension.sql',
      '0008_moderation.sql',
      '0009_temporary_bans.sql',
      '0010_message_pipeline.sql',
      '0011_member_pending.sql',
    ];
    for (const file of later) rmSync(path.join(directory, file));
    // The SQL alone: the step as it is now writes settings the older schema does not hold.
    const connection = database.settings('empirebot_migrator');
    const onError = () => undefined;
    await withOwnerSession(connection, onError, ({ client }) => runMigrations(client, series));
    const owner = database.pool('postgres');
    await owner.query(
      `INSERT INTO empirebot.guild (id, name, owner_id) VALUES (1, 'g', 9);
       INSERT INTO empirebot.member (guild_id, user_id, locale) VALUES (1, 10, 'en');
       INSERT INTO empirebot.member_block (guild_id, user_id, reason) VALUES (1, 10, 'r');
       INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data) VALUES (1, 'core', 1, '{}')`,
    );

    await runMigrate(database, { series: [sharedMigrations, sampleMigrations] });

    const { rows } = await owner.query(
      `SELECT (SELECT count(*)::int FROM empirebot.guild) AS guilds,
              (SELECT locale FROM empirebot.member) AS locale,
              (SELECT reason FROM empirebot.member_block) AS reason,
              (SELECT count(*)::int FROM empirebot.audit_event) AS audit,
              has_table_privilege('empirebot_bot', 'empirebot.guild', 'DELETE') AS "botDeletes"`,
    );
    expect(rows).toEqual([{ guilds: 1, locale: 'en', reason: 'r', audit: 1, botDeletes: false }]);
    expect(await history()).toEqual([{ series: 'sample', number: 1 }, ...SHIPPED]);
    // Replaced in place: the triggers of 0001 still run the functions of 0005.
    await owner.query('UPDATE empirebot.guild_setting SET schema_version = 2');
    const notices = await owner.query(
      "SELECT key -> 'versionChanged' AS changed FROM empirebot.change_notice WHERE operation = 'update'",
    );
    expect(notices.rows).toEqual([{ changed: true }]);
  });

  it('adds suspension and moderation to a database at 0006 that holds data, and keeps it', async () => {
    const { directory, series } = copyOfShared();
    const later = ['0007_staff_suspension.sql', '0008_moderation.sql', '0009_temporary_bans.sql'];
    for (const file of [...later, '0010_message_pipeline.sql', '0011_member_pending.sql']) {
      rmSync(path.join(directory, file));
    }
    const connection = database.settings('empirebot_migrator');
    await withOwnerSession(connection, () => undefined, ({ client }) => runMigrations(client, series));
    const owner = database.pool('postgres');
    await owner.query(
      `INSERT INTO empirebot.guild (id, name, owner_id) VALUES (1, 'g', 9);
       INSERT INTO empirebot.member (guild_id, user_id, locale) VALUES (1, 10, 'en');
       INSERT INTO empirebot.staff_verification (user_id) VALUES (10);
       UPDATE empirebot.retention_setting SET member_grace_days = 12`,
    );

    // The SQL alone, so that what the new columns start with is what the migration gives the row that is there.
    await withOwnerSession(connection, () => undefined, ({ client }) => runMigrations(client, [sharedMigrations]));

    const { rows } = await owner.query(
      `SELECT (SELECT locale FROM empirebot.member) AS locale,
              (SELECT count(*)::int FROM empirebot.staff_verification) AS verified,
              r.member_grace_days AS grace, r.case_retention_days AS retention, r.case_link_days AS link,
              has_table_privilege('empirebot_bot', 'empirebot.moderation_case', 'INSERT') AS "botWrites",
              has_table_privilege('empirebot_web', 'empirebot.staff_suspension', 'SELECT') AS "webReads"
         FROM empirebot.retention_setting r`,
    );
    expect(rows).toEqual([
      { locale: 'en', verified: 1, grace: 12, retention: 365, link: 365, botWrites: true, webReads: false },
    ]);
    expect(await history()).toEqual(SHIPPED);
  });

  it('marks only the owner row as suspending nothing on a database at 0008, and ends no ban that is there', async () => {
    const { directory, series } = copyOfShared();
    const after = ['0009_temporary_bans.sql', '0010_message_pipeline.sql', '0011_member_pending.sql'];
    for (const file of after) rmSync(path.join(directory, file));
    const connection = database.settings('empirebot_migrator');
    await withOwnerSession(connection, () => undefined, ({ client }) => runMigrations(client, series));
    const owner = database.pool('postgres');
    await owner.query(
      `INSERT INTO empirebot.guild (id, name, owner_id) VALUES (1, 'g', 9);
       INSERT INTO empirebot.staff_suspension (guild_id, user_id) VALUES (1, 9), (1, 10);
       INSERT INTO empirebot.moderation_case (guild_id, number, kind, target_id, reason, request_id, state)
       VALUES (1, 1, 'ban', 11, 'r', 'q', 'applied')`,
    );

    await withOwnerSession(connection, () => undefined, ({ client }) => runMigrations(client, [sharedMigrations]));

    const { rows } = await owner.query(
      'SELECT user_id::int AS "user", suspends FROM empirebot.staff_suspension ORDER BY user_id',
    );
    expect(rows).toEqual([
      { user: 9, suspends: false },
      { user: 10, suspends: true },
    ]);
    const cases = await owner.query('SELECT ends_at, closed_at, expiry_alerted_at FROM empirebot.moderation_case');
    expect(cases.rows).toEqual([{ ends_at: null, closed_at: null, expiry_alerted_at: null }]);
  });

  it('applies each file once when two runs start together', async () => {
    const { directory, series } = copyOfShared();
    writeFileSync(path.join(directory, '0012_slow.sql'), 'SELECT pg_sleep(1); CREATE TABLE empirebot.once (id int);');

    await Promise.all([runMigrate(database, { series }), runMigrate(database, { series })]);

    expect(await history()).toEqual([
      { series: 'shared', number: 1 },
      { series: 'shared', number: 2 },
      { series: 'shared', number: 3 },
      { series: 'shared', number: 4 },
      { series: 'shared', number: 5 },
      { series: 'shared', number: 6 },
      { series: 'shared', number: 7 },
      { series: 'shared', number: 8 },
      { series: 'shared', number: 9 },
      { series: 'shared', number: 10 },
      { series: 'shared', number: 11 },
      { series: 'shared', number: 12 },
    ]);
  });

  it('refuses a changed file and applies nothing else', async () => {
    const { directory, series } = copyOfShared();
    await runMigrate(database, { series });
    writeFileSync(path.join(directory, '0001_base.sql'), '-- edited\n', { flag: 'a' });
    writeFileSync(path.join(directory, '0012_next.sql'), 'CREATE TABLE empirebot.next (id int);');

    await expect(runMigrate(database, { series })).rejects.toMatchObject({ code: 'checksum_mismatch' });

    expect(await tableExists('empirebot.next')).toBe(false);
  });

  it('leaves nothing of a file that fails, and keeps the files before it', async () => {
    const { directory, series } = copyOfShared();
    writeFileSync(path.join(directory, '0012_broken.sql'), 'CREATE TABLE empirebot.half (id int); SELECT 1 / 0;');

    await expect(runMigrate(database, { series })).rejects.toMatchObject({
      code: 'sql_failed',
      context: { series: 'shared', number: 12, sqlState: '22012' },
    });

    expect(await tableExists('empirebot.half')).toBe(false);
    expect(await history()).toEqual(SHIPPED);
  });

  it('cannot be run by an application role', async () => {
    await expect(runMigrate(database, { connection: database.settings('empirebot_bot') })).rejects.toMatchObject({
      code: '42501',
    });

    expect(await tableExists('empirebot.schema_migration')).toBe(false);
  });

  it('refuses a wrong password at once', async () => {
    const connection = { ...database.settings('empirebot_migrator'), password: () => 'wrong' };

    await expect(runMigrate(database, { connection })).rejects.toMatchObject({ code: '28P01' });
  });

  it.each([
    'empirebot_owner',
    'empirebot_migrator',
    'pg_read_server_files',
    'pg_write_server_files',
    'pg_execute_server_program',
    'pg_read_all_data',
    'pg_write_all_data',
  ])('keeps bot and web from running as a member of %s', async (membership) => {
    // A role of its own for this test: the cluster roles are shared by every test database.
    const probe = `probe_${membership}`;
    const client = await database.pool('postgres').connect();
    try {
      await client.query(`CREATE ROLE ${probe}`);
      await client.query(`SET ROLE ${probe}`);
      await expect(assertApplicationRole(client)).resolves.toBeUndefined();
      await client.query(`RESET ROLE; GRANT ${membership} TO ${probe}; SET ROLE ${probe}`);

      await expect(assertApplicationRole(client)).rejects.toBeInstanceOf(ElevatedRoleError);
    } finally {
      await client.query(`RESET ROLE; DROP ROLE IF EXISTS ${probe}`);
      client.release();
    }
  });

  it('opens the database of bot and web for an application role only', async () => {
    const target = (role: TestRole) => {
      const { host, port, database: name, user, password } = database.settings(role);
      return { host, port, database: name, user, password: new Secret(password()) };
    };

    const pool = await openApplicationDatabase('bot', target('empirebot_bot'), silentLogger());
    try {
      const { rows } = await pool.query('SELECT current_user AS role, current_setting($1) AS name', [
        'application_name',
      ]);
      expect(rows[0]).toEqual({ role: 'empirebot_bot', name: 'empirebot-bot' });
    } finally {
      await pool.end();
    }
    await expect(openApplicationDatabase('web', target('empirebot_migrator'), silentLogger())).rejects.toBeInstanceOf(
      ElevatedRoleError,
    );
  });

  it('keeps bot and web from running with a role that can change the structure', async () => {
    const migrator = createPool(database.settings('empirebot_migrator'), () => undefined);
    try {
      await expect(assertApplicationRole(migrator)).rejects.toBeInstanceOf(ElevatedRoleError);
      await expect(assertApplicationRole(database.pool('postgres'))).rejects.toBeInstanceOf(ElevatedRoleError);
      await expect(assertApplicationRole(database.pool('empirebot_bot'))).resolves.toBeUndefined();
      await expect(assertApplicationRole(database.pool('empirebot_web'))).resolves.toBeUndefined();
    } finally {
      await migrator.end();
    }
  });
});
