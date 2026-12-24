import { type HealthCheck, type HealthServer, type Logger, startHealthServer } from '@empirecommunity/bot-core';
import type { FastifyInstance } from 'fastify';

export interface ServeOptions {
  readonly app: FastifyInstance;
  readonly host: string;
  readonly port: number;
  readonly healthPort: number;
  readonly database: HealthCheck;
  readonly logger: Logger;
  readonly stopRequested: Promise<unknown>;
}

/**
 * Listens until asked to stop. Whatever fails, both ports are closed before this returns: an open one would keep a
 * process that cannot be healthy alive, and it would never be started again.
 */
export async function serve(options: ServeOptions): Promise<void> {
  const { app, host, port, healthPort, database, logger, stopRequested } = options;
  let health: HealthServer | undefined;
  try {
    await app.listen({ host, port });
    health = await startHealthServer(healthPort, { database, listener: () => app.server.listening });
    logger.info('process.ready');
    await stopRequested;
    logger.info('process.stopping');
  } finally {
    // Waits for the sign-ins still running, so that their tokens are revoked.
    await app.close();
    await health?.close();
  }
}
