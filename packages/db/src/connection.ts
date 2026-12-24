import pg from 'pg';

export interface ConnectionSettings {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: () => string;
  readonly applicationName: string;
  readonly maxConnections: number;
}

export type Pool = pg.Pool;
export type Client = pg.PoolClient;

/** The server answered and refused: retrying the same configuration cannot work. */
export class DatabaseRejectedError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`the database refused the connection (${code})`);
    this.name = 'DatabaseRejectedError';
    this.code = code;
  }
}

// invalid_authorization_specification, invalid_password, invalid_catalog_name, insufficient_privilege
const REFUSAL_CODES = new Set(['28000', '28P01', '3D000', '42501']);
const CONNECT_TIMEOUT_MS = 5000;
const FIRST_DELAY_MS = 500;
const MAX_DELAY_MS = 5000;

export function createPool(
  settings: ConnectionSettings,
  onError: (error: Error) => void,
  onConnect?: (client: pg.ClientBase) => Promise<void>,
): Pool {
  const pool = new pg.Pool({
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    password: settings.password,
    max: settings.maxConnections,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    // The limits of a statement act in the database: a peer that vanished is noticed by TCP alone.
    keepAlive: true,
    // Named explicitly so that pg does not fall back to PG* environment variables: only the config module reads the
    // environment (docs/contracts/runtime.md).
    application_name: settings.applicationName,
    options: '-c client_min_messages=warning',
    ssl: false,
    ...(onConnect ? { onConnect } : {}),
  });
  // Without a listener an idle connection that drops ends the process.
  pool.on('error', onError);
  return pool;
}

export function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
}

export interface WaitOptions {
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly onRetry?: (code: string) => void;
}

const defaultSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for the database to accept connections, with backoff, and gives up after the time limit. */
export async function waitForDatabase(pool: Pick<Pool, 'query'>, options: WaitOptions = {}): Promise<void> {
  const { timeoutMs = 60_000, now = Date.now, sleep = defaultSleep, onRetry } = options;
  const deadline = now() + timeoutMs;
  for (let delay = FIRST_DELAY_MS; ; delay = Math.min(delay * 2, MAX_DELAY_MS)) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (error) {
      const code = errorCode(error);
      if (REFUSAL_CODES.has(code)) throw new DatabaseRejectedError(code);
      if (now() + delay > deadline) throw error;
      onRetry?.(code);
      await sleep(delay);
    }
  }
}

export async function pingDatabase(pool: Pick<Pool, 'query'>): Promise<boolean> {
  await pool.query('SELECT 1');
  return true;
}
