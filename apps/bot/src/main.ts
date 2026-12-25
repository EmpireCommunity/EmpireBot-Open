import {
  checkTombstonePeriod,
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
import { createModerationService } from '@empirecommunity/bot-domain';
import { type BotApp, createBotApp } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { composeAutomod } from './automod.js';

import { composeBot } from './compose.js';
import { startDataJobs } from './data-jobs.js';
import { recoverOnceConnected, startModerationJobs } from './moderation-jobs.js';
import { deferredModerationPort } from './moderation-port.js';
import { catalogTrees, installedManifests, installedModules } from './modules.js';
import { withPanelAddress } from './panel-address.js';
import { composeRoles } from './roles.js';
import { composeWelcome } from './welcome.js';

guardProcess('bot');
await runProcess('bot', async () => {
  const config = loadBotConfig();
  const logger = createLogger('bot', config.logLevel);
  if (!config.requireStaffTwoFactor) logger.warn('security.two_factor_off', { appProfile: config.appProfile });
  const pool = await openApplicationDatabase('bot', config.database, logger);
  await checkTombstonePeriod(pool, config.tombstoneDays);
  const manifests = [coreManifest, ...installedManifests];
  const jobs = createJobs({ pool, manifests, logger });
  // Read only while an interaction is handled, after the application exists.
  let app: BotApp | undefined;
  const authorizer = createAuthorizer({
    pool,
    manifests,
    requireTwoFactor: config.requireStaffTwoFactor,
    botUserId: () => app?.botUserId(),
    channels: async (guildId, signal) => {
      if (!app) throw new Error('the bot has not started');
      return app.roles.channels(guildId, signal);
    },
    logger,
  });
  try {
    const { data, configuration, ...composed } = composeBot({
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
    const moderation = createModerationService({
      pool,
      authorizer,
      port: deferredModerationPort(() => app?.moderation),
      staff: composed.alerts.staffNotices,
      limit: config.punishments,
      logger,
    });
    const roles = composeRoles({
      pool,
      authorizer,
      configuration,
      alerts: composed.alerts,
      manifests,
      logger,
      app: () => app,
    });
    const welcome = composeWelcome({
      pool,
      configuration,
      alerts: composed.alerts,
      logger,
      app: () => app,
    });
    const translator = withPanelAddress(
      createTranslator(readCatalogs(catalogTrees), (key) => logger.warn('i18n.missing', { key })),
      config.publicUrl,
    );
    const automod = composeAutomod({
      pool,
      authorizer,
      configuration,
      moderation,
      alerts: composed.alerts,
      translator,
      manifests,
      messageContent: config.messageContent,
      windowMinutes: config.punishments.windowMinutes,
      logger,
      app: () => app,
    });
    app = createBotApp({
      modules: installedModules(moderation, roles, welcome, automod),
      translator,
      ...composed,
      logger,
      token: config.discordBotToken,
      allowedGuildIds: config.allowedGuildIds,
      messageContent: config.messageContent,
      mirror: createMirrorStore(pool),
    });
    const connected = app;
    await jobs.start();
    await startDataJobs(jobs, data);
    await startModerationJobs(jobs, moderation);
    const giveUpRecovery = recoverOnceConnected({ moderation, isConnected: () => connected.isConnected(), logger });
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
      giveUpRecovery();
      automod.stop();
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
