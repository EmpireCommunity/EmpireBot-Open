import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { assertApplicationRole, createPool, ElevatedRoleError, sharedMigrations } from '@empirecommunity/bot-db';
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
];

function copyOfShared() {
  const directory = mkdtempSync(path.join(tmpdir(), 'series-test-'));
  folders.push(directory);
  for (const file of readdirSync(sharedMigrations.directory)) {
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

  it('applies each file once when two runs start together', async () => {
    const { directory, series } = copyOfShared();
    writeFileSync(path.join(directory, '0005_slow.sql'), 'SELECT pg_sleep(1); CREATE TABLE empirebot.once (id int);');

    await Promise.all([runMigrate(database, { series }), runMigrate(database, { series })]);

    expect(await history()).toEqual([
      { series: 'shared', number: 1 },
      { series: 'shared', number: 2 },
      { series: 'shared', number: 3 },
      { series: 'shared', number: 4 },
      { series: 'shared', number: 5 },
    ]);
  });

  it('refuses a changed file and applies nothing else', async () => {
    const { directory, series } = copyOfShared();
    await runMigrate(database, { series });
    writeFileSync(path.join(directory, '0001_base.sql'), '-- edited\n', { flag: 'a' });
    writeFileSync(path.join(directory, '0005_next.sql'), 'CREATE TABLE empirebot.next (id int);');

    await expect(runMigrate(database, { series })).rejects.toMatchObject({ code: 'checksum_mismatch' });

    expect(await tableExists('empirebot.next')).toBe(false);
  });

  it('leaves nothing of a file that fails, and keeps the files before it', async () => {
    const { directory, series } = copyOfShared();
    writeFileSync(path.join(directory, '0005_broken.sql'), 'CREATE TABLE empirebot.half (id int); SELECT 1 / 0;');

    await expect(runMigrate(database, { series })).rejects.toMatchObject({
      code: 'sql_failed',
      context: { series: 'shared', number: 5, sqlState: '22012' },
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
