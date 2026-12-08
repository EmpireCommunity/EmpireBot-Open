import {
  coreManifest,
  createLogger,
  guardProcess,
  loadBotConfig,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
  startHealthServer,
} from '@empirecommunity/bot-core';
import { createJobs } from '@empirecommunity/bot-core/queues';
import { markMirrorStale, pingDatabase } from '@empirecommunity/bot-db';
import { createBotApp } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';

import { catalogTrees, installed } from './modules.js';
import { interimPorts } from './ports.js';

guardProcess('bot');
await runProcess('bot', async () => {
  const config = loadBotConfig();
  const logger = createLogger('bot', config.logLevel);
  const pool = await openApplicationDatabase('bot', config.database, logger);
  const manifests = [coreManifest, ...installed.map(({ manifest }) => manifest)];
  const jobs = createJobs({ pool, manifests, logger });
  try {
    const app = createBotApp({
      modules: installed,
      translator: createTranslator(readCatalogs(catalogTrees), (key) => logger.warn('i18n.missing', { key })),
      ports: interimPorts,
      logger,
      token: config.discordBotToken,
      allowedGuildIds: config.allowedGuildIds,
      markMirrorStale: () => markMirrorStale(pool),
    });
    await jobs.start();
    const stopRequested = shutdownSignal();
    const health = await startHealthServer(config.healthPort, {
      database: () => pingDatabase(pool),
      gateway: () => app.isConnected(),
    });
    logger.info('process.ready');
    try {
      // Not awaited: while Discord cannot be reached the process stays up, unhealthy, and keeps trying.
      const connecting = app.start();
      await Promise.race([stopRequested, app.fatal, connecting.then(() => stopRequested)]);
      logger.info('process.stopping');
    } finally {
      await app.stop();
      await health.close();
    }
  } finally {
    await jobs.stop();
    await pool.end();
  }
});
// Not left to the event loop: after a failed first connection the library goes on trying and would keep it alive.
process.exit();
