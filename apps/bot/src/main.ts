import {
  coreManifest,
  createAuthorizer,
  createLogger,
  guardProcess,
  loadBotConfig,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
  startHealthServer,
} from '@empirecommunity/bot-core';
import { createJobs } from '@empirecommunity/bot-core/queues';
import { createMirrorStore, pingDatabase } from '@empirecommunity/bot-db';
import { type BotApp, createBotApp } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';

import { composeBot } from './compose.js';
import { catalogTrees, installedManifests, installedModules } from './modules.js';

// Once a day, at an hour with little traffic (UTC).
const PURGE_CRON = '23 3 * * *';

guardProcess('bot');
await runProcess('bot', async () => {
  const config = loadBotConfig();
  const logger = createLogger('bot', config.logLevel);
  if (!config.requireStaffTwoFactor) logger.warn('security.two_factor_off', { appProfile: config.appProfile });
  const pool = await openApplicationDatabase('bot', config.database, logger);
  const manifests = [coreManifest, ...installedManifests];
  const jobs = createJobs({ pool, manifests, logger });
  // Read only while an interaction is handled, after the application exists.
  let app: BotApp | undefined;
  const authorizer = createAuthorizer({
    pool,
    manifests,
    requireTwoFactor: config.requireStaffTwoFactor,
    botUserId: () => app?.botUserId(),
    logger,
  });
  try {
    const { data, ...composed } = composeBot({
      pool,
      authorizer,
      manifests,
      logger,
      alerts: {
        ...config.alerts,
        sender: {
          send: (...alert) => app?.sendAlert(...alert) ?? Promise.reject(new Error('the bot has not started')),
        },
      },
      memberData: {
        pseudonymKey: config.pseudonymKey,
        tombstoneDays: config.tombstoneDays,
        enqueueErase: async (requestId) => {
          await jobs.send('core.erase', { requestId });
        },
      },
    });
    app = createBotApp({
      modules: installedModules(pool),
      translator: createTranslator(readCatalogs(catalogTrees), (key) => logger.warn('i18n.missing', { key })),
      ...composed,
      logger,
      token: config.discordBotToken,
      allowedGuildIds: config.allowedGuildIds,
      mirror: createMirrorStore(pool),
    });
    const connected = app;
    await jobs.start();
    await jobs.work('core.erase', (job) => data.runErase(String(job.data['requestId'])));
    await jobs.work('core.purge', () => data.purge());
    await jobs.schedule('core.purge', PURGE_CRON, {});
    // A confirmation whose job was lost with the process runs now.
    await data.resumeErases();
    const stopRequested = shutdownSignal();
    const health = await startHealthServer(config.healthPort, {
      database: () => pingDatabase(pool),
      gateway: () => connected.isConnected(),
    });
    logger.info('process.ready');
    try {
      // Not awaited: while Discord cannot be reached the process stays up, unhealthy, and keeps trying.
      const connecting = connected.start();
      await Promise.race([stopRequested, connected.fatal, connecting.then(() => stopRequested)]);
      logger.info('process.stopping');
    } finally {
      await connected.stop();
      await health.close();
    }
  } finally {
    await authorizer.close();
    await jobs.stop();
    await pool.end();
  }
});
// Not left to the event loop: after a failed first connection the library goes on trying and would keep it alive.
process.exit();
