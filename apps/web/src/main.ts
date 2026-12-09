import {
  createLogger,
  loadWebConfig,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
  startHealthServer,
} from '@empirecommunity/bot-core';
import { pingDatabase } from '@empirecommunity/bot-db';

// The panel is not here yet: this process checks its configuration and database and answers the health check.
await runProcess('web', async () => {
  const config = loadWebConfig();
  const logger = createLogger('web', config.logLevel);
  if (!config.requireStaffTwoFactor) logger.warn('security.two_factor_off', { appProfile: config.appProfile });
  const pool = await openApplicationDatabase('web', config.database, logger);
  try {
    const stopRequested = shutdownSignal();
    const health = await startHealthServer(config.healthPort, { database: () => pingDatabase(pool) });
    logger.info('process.ready');
    await stopRequested;
    logger.info('process.stopping');
    await health.close();
  } finally {
    await pool.end();
  }
});
