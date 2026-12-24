import {
  assertApplicationRole,
  type ConnectionSettings,
  createPool,
  DatabaseRejectedError,
  loudLogSettings,
  ElevatedRoleError,
  type Pool,
  waitForDatabase,
} from '@empirecommunity/bot-db';

import { ConfigError, EXIT_CONFIG } from './config/error.js';
import type { DatabaseSettings, ProcessName } from './config/load.js';
import { createLogger, errorSummary, type LogDestination, type Logger } from './logger.js';

// One pool per process. Each stays below the connection limit of its database role.
const POOL_SIZE = { bot: 10, web: 10, migrate: 3 } as const;

export function connectionSettings(processName: ProcessName, database: DatabaseSettings): ConnectionSettings {
  const { password, ...target } = database;
  return {
    ...target,
    password: () => password.reveal(),
    applicationName: `empirebot-${processName}`,
    maxConnections: POOL_SIZE[processName],
  };
}

/** The pool of bot or web: waits for the database and refuses a role that could change its structure. */
export async function openApplicationDatabase(
  processName: 'bot' | 'web',
  database: DatabaseSettings,
  logger: Logger,
): Promise<Pool> {
  const pool = createPool(connectionSettings(processName, database), (error) =>
    logger.error('database.error', { error: errorSummary(error) }),
  );
  try {
    await waitForDatabase(pool, { onRetry: (code) => logger.warn('database.waiting', { code }) });
    await assertApplicationRole(pool);
    const settings = await loudLogSettings(pool);
    if (settings.length > 0) logger.warn('database.logs_rows', { settings });
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}

/** Resolves on the first SIGTERM or SIGINT. Call it before announcing readiness. */
export function shutdownSignal(): Promise<void> {
  return new Promise((resolve) => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => resolve());
  });
}

/**
 * Ends the process on anything nobody caught, logging only the class and code of the error. Left to itself, Node prints
 * the whole object, and a failed Discord request holds the interaction token in its URL.
 */
export function guardProcess(
  processName: ProcessName,
  {
    destination,
    source = process,
    exit = (code: number) => process.exit(code),
  }: {
    readonly destination?: LogDestination;
    readonly source?: NodeJS.EventEmitter;
    readonly exit?: (code: number) => void;
  } = {},
): void {
  const logger = createLogger(processName, 'info', destination);
  const crash = (event: string) => (error: unknown) => {
    logger.fatal(event, { error: errorSummary(error) });
    exit(1);
  };
  source.on('unhandledRejection', crash('process.unhandled_rejection'));
  source.on('uncaughtException', crash('process.uncaught_exception'));
}

/** 78 for what only a change of configuration can fix; 1 for everything else. */
export function exitCodeFor(error: unknown): number {
  const isConfiguration =
    error instanceof ConfigError || error instanceof DatabaseRejectedError || error instanceof ElevatedRoleError;
  return isConfiguration ? EXIT_CONFIG : 1;
}

function contextOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'context' in error ? error.context : null;
}

/** Entry point of a process: reports a failure without values and sets the exit code. */
export async function runProcess(
  processName: ProcessName,
  main: () => Promise<void>,
  /** Where the failure is logged; standard output when absent. */
  destination?: LogDestination,
): Promise<void> {
  try {
    await main();
  } catch (error) {
    if (error instanceof ConfigError) {
      // Written for the operator, and holds names only.
      process.stderr.write(`${error.message}\n`);
    } else {
      createLogger(processName, 'info', destination).fatal('process.failed', {
        error: errorSummary(error),
        // Ids and codes naming what failed; "context" would be redacted by its name.
        where: contextOf(error),
      });
    }
    process.exitCode = exitCodeFor(error);
  }
}
