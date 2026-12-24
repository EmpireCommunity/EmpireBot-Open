// The tombstone command run as an operator runs it: a process of its own, against a real database.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { installedManifests } from '../../apps/bot/src/modules.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createTestDatabase, runMigrate, type TestDatabase } from '../../packages/core/src/testkit/database.testkit.js';
import { sharedMigrations } from '../../packages/db/src/index.js';
import { sampleMigrations } from '../../packages/db/src/sample.js';

// Built by `tsc -b`, which runs before these tests.
const COMMAND = fileURLToPath(new URL('../../apps/bot/dist/tombstones.js', import.meta.url));
const run = promisify(execFile);
const folder = mkdtempSync(path.join(tmpdir(), 'tombstone-command-'));
const file = path.join(folder, 'tombstones.json');
let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, {
    series: [sharedMigrations, sampleMigrations],
    manifests: [coreManifest, ...installedManifests],
  });
});
afterAll(async () => {
  rmSync(folder, { recursive: true, force: true });
  await database.drop();
});

const query = async (sql: string) => (await database.pool('postgres').query(sql)).rows as Record<string, unknown>[];

/** `nodeOptions` reach the process before its code does. */
async function command(args: string[], nodeOptions: string[] = []) {
  const connection = database.settings('empirebot_bot');
  const password = typeof connection.password === 'function' ? await connection.password() : connection.password;
  return run(process.execPath, [...nodeOptions, COMMAND, ...args], {
    env: {
      PATH: process.env['PATH'],
      DATABASE_HOST: connection.host,
      DATABASE_PORT: String(connection.port),
      DATABASE_NAME: connection.database,
      DATABASE_USER: connection.user,
      DATABASE_PASSWORD: password,
      DISCORD_BOT_TOKEN: 'synthetic-token',
      PSEUDONYM_KEY: 'synthetic-pseudonym'.padEnd(32, '-'),
    },
  });
}

describe('node apps/bot/dist/tombstones.js', () => {
  it('exports the deletions and applies them to a database that lost them', async () => {
    await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES (1, 'g', 90)`);
    await query(`INSERT INTO empirebot.member (guild_id, user_id, locale) VALUES (1, 10, 'en')`);
    await query('INSERT INTO empirebot.deletion_tombstone (guild_id, user_id) VALUES (1, 10)');

    await command(['export', file]);
    await query('DELETE FROM empirebot.deletion_tombstone');
    await command(['apply', file]);

    expect(JSON.parse(readFileSync(file, 'utf8')).tombstones).toHaveLength(1);
    expect(await query('SELECT locale FROM empirebot.member')).toEqual([{ locale: null }]);
    expect(await query('SELECT user_id FROM empirebot.deletion_tombstone')).toEqual([{ user_id: '10' }]);
  }, 60_000);

  it('keeps what the database clock says is recent, whatever the clock of the host says', async () => {
    // A host one year ahead: by its own clock, every entry would be past the retention.
    const ahead = `const Real = Date; const now = () => Real.now() + 365 * 86_400_000;
      globalThis.Date = class extends Real {
        constructor(...parts) { super(...(parts.length > 0 ? parts : [now()])); }
        static now() { return now(); }
      };`;

    await command(['export', file], ['--import', `data:text/javascript,${encodeURIComponent(ahead)}`]);

    expect(JSON.parse(readFileSync(file, 'utf8')).tombstones).toHaveLength(1);
  }, 60_000);

  it('refuses arguments it does not know with the configuration exit code', async () => {
    await expect(command(['drop', file])).rejects.toMatchObject({ code: 78 });
  }, 60_000);
});
