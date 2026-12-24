import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type ConnectionSettings, createPool, type Pool, sharedMigrations } from '@empirecommunity/bot-db';

import { createLogger, type Logger } from '../logger.js';
import { coreManifest } from '../manifest.js';
import { migrate, type MigrateSettings } from '../queues/migrate.js';

// A PostgreSQL whose roles were created by docker/postgres/roles.sh. Never point this at a database with real data:
// the tests create databases and drop them.
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`integration tests need ${name}`);
  return value;
}

const PASSWORD_FILE = {
  postgres: 'postgres_password',
  empirebot_migrator: 'db_migrator_password',
  empirebot_bot: 'db_bot_password',
  empirebot_web: 'db_web_password',
} as const;

export type TestRole = keyof typeof PASSWORD_FILE;

const DATABASE_SQL = new URL('../../../../docker/postgres/database.sql', import.meta.url);

function settingsFor(database: string, role: TestRole, maxConnections: number): ConnectionSettings {
  const secrets = required('TEST_DATABASE_SECRETS_DIR');
  return {
    host: required('TEST_DATABASE_HOST'),
    port: Number(process.env['TEST_DATABASE_PORT'] ?? 5432),
    database,
    user: role,
    password: () => readFileSync(path.resolve(secrets, PASSWORD_FILE[role]), 'utf8').trim(),
    applicationName: 'empirebot-test',
    maxConnections,
  };
}

export interface TestDatabase {
  settings(role: TestRole): ConnectionSettings;
  /** One pool per role, closed by drop(). */
  pool(role: TestRole): Pool;
  drop(): Promise<void>;
}

/** A new database prepared as an operator would prepare it, with nothing migrated yet. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const ignore = () => undefined;
  const maintenance = createPool(settingsFor('postgres', 'postgres', 1), ignore);
  await maintenance.query(`CREATE DATABASE ${name}`);
  const pools = new Map<TestRole, Pool>();
  const pool = (role: TestRole): Pool => {
    const existing = pools.get(role);
    if (existing) return existing;
    const created = createPool(settingsFor(name, role, 3), ignore);
    pools.set(role, created);
    return created;
  };
  await pool('postgres').query(readFileSync(DATABASE_SQL, 'utf8'));
  return {
    settings: (role) => settingsFor(name, role, 3),
    pool,
    async drop() {
      await Promise.all([...pools.values()].map((open) => open.end()));
      await maintenance.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await maintenance.end();
    },
  };
}

/** Everything an async source gives, such as the files of an export. */
export async function collect<Item>(source: AsyncIterable<Item>): Promise<Item[]> {
  const items: Item[] = [];
  for await (const item of source) items.push(item);
  return items;
}

export function silentLogger(lines: string[] = []): Logger {
  return createLogger('test', 'debug', { write: (line: string) => void lines.push(line) });
}

export function runMigrate(database: TestDatabase, overrides: Partial<MigrateSettings> = {}): Promise<void> {
  return migrate({
    connection: database.settings('empirebot_migrator'),
    series: [sharedMigrations],
    manifests: [coreManifest],
    memberGraceDays: 30,
    caseRetentionDays: 365,
    caseLinkDays: 365,
    messageLogRetentionDays: 7,
    logger: silentLogger(),
    ...overrides,
  });
}
