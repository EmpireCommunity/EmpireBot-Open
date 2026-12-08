import {
  coreManifest,
  createLogger,
  loadBotConfig,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
  startHealthServer,
} from '@empirecommunity/bot-core';
import { createJobs } from '@empirecommunity/bot-core/queues';
import { pingDatabase } from '@empirecommunity/bot-db';
import { sampleManifest } from '@empirecommunity/bot-modules/sample';

// Installed modules: an explicit list, the same as in apps/migrate (docs/contracts/packages.md, section 5).
const manifests = [coreManifest, sampleManifest];

await runProcess('bot', async () => {
  const config = loadBotConfig();
  const logger = createLogger('bot', config.logLevel);
  const pool = await openApplicationDatabase('bot', config.database, logger);
  const jobs = createJobs({ pool, manifests, logger });
  try {
    await jobs.start();
    const stopRequested = shutdownSignal();
    // The gateway is not connected yet, so bot reports itself unhealthy until it is added.
    const health = await startHealthServer(config.healthPort, {
      database: () => pingDatabase(pool),
      gateway: () => false,
    });
    logger.info('process.ready');
    await stopRequested;
    logger.info('process.stopping');
    await health.close();
  } finally {
    await jobs.stop();
    await pool.end();
  }
});
