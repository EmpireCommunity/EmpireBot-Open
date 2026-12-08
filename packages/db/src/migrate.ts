import type pg from 'pg';

import { type Client, type ConnectionSettings, createPool, errorCode, type Pool, waitForDatabase } from './connection.js';
import {
  type AppliedMigration,
  type Migration,
  MigrationError,
  type MigrationSeries,
  planMigrations,
  readSeries,
} from './plan.js';
import { OWNER_ROLE } from './roles.js';

// Any two numbers that no other program uses on the same database: "ebot" and the first lock of this project.
const LOCK_KEY = [0x65626f74, 1] as const;
const HISTORY_TABLE = 'empirebot.schema_migration';

export interface OwnerSession {
  /** Holds the lock: migrations and grants run here. */
  readonly client: Client;
  /** Further connections of the same role, for pg-boss. */
  readonly pool: Pool;
}

async function asOwner(client: pg.ClientBase): Promise<void> {
  await client.query(`SET ROLE ${OWNER_ROLE}`);
}

/**
 * Runs the whole migrate step with the owner role and a database-wide lock, so that two runs never overlap. Every
 * connection logs in as the migrator and does SET ROLE before anything else.
 */
export async function withOwnerSession<T>(
  settings: ConnectionSettings,
  onError: (error: Error) => void,
  work: (session: OwnerSession) => Promise<T>,
): Promise<T> {
  const pool = createPool(settings, onError, asOwner);
  try {
    await waitForDatabase(pool);
    const client = await pool.connect();
    client.on('error', onError);
    try {
      await client.query('SELECT pg_catalog.pg_advisory_lock($1, $2)', [...LOCK_KEY]);
      return await work({ client, pool });
    } finally {
      // Closing the connection releases the lock, whatever state the work left it in.
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}

async function readApplied(client: Client): Promise<AppliedMigration[]> {
  // No grant: the application roles cannot reach the history.
  await client.query(`CREATE TABLE IF NOT EXISTS ${HISTORY_TABLE} (
    series text NOT NULL,
    number integer NOT NULL,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (series, number)
  )`);
  const { rows } = await client.query<AppliedMigration>(`SELECT series, number, checksum FROM ${HISTORY_TABLE}`);
  return rows;
}

// One transaction per file, with its history row: a file is either applied and recorded, or neither.
async function apply(client: Client, migration: Migration): Promise<void> {
  const { series, number, checksum, sql } = migration;
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query(`INSERT INTO ${HISTORY_TABLE} (series, number, checksum) VALUES ($1, $2, $3)`, [
      series,
      number,
      checksum,
    ]);
    await client.query('COMMIT');
  } catch (error) {
    // A lost connection refuses the rollback too, and the server rolls back by itself. What failed first is reported.
    await client.query('ROLLBACK').catch(() => undefined);
    throw new MigrationError('sql_failed', { series, number, sqlState: errorCode(error) });
  }
}

/** Applies what is pending. Nothing runs when an applied file is missing or changed. */
export async function runMigrations(
  client: Client,
  series: readonly MigrationSeries[],
): Promise<readonly Migration[]> {
  const files = series.map(readSeries);
  const plan = planMigrations(files, await readApplied(client));
  for (const migration of plan) await apply(client, migration);
  return plan;
}
