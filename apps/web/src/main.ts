import {
  createLogger,
  guardProcess,
  loadWebConfig,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
  startHealthServer,
} from '@empirecommunity/bot-core';
import { pingDatabase } from '@empirecommunity/bot-db';
import { readCatalogs } from '@empirecommunity/bot-i18n';
import { createDiscordLogin, createWebApp, redirectUriOf } from '@empirecommunity/bot-web';

import { catalogTrees, installedModules } from './modules.js';

// The panel is not built yet: this process serves the two-factor verification page only.
guardProcess('web');
await runProcess('web', async () => {
  const config = loadWebConfig();
  const logger = createLogger('web', config.logLevel);
  if (!config.requireStaffTwoFactor) logger.warn('security.two_factor_off', { appProfile: config.appProfile });
  const pool = await openApplicationDatabase('web', config.database, logger);
  try {
    const stopRequested = shutdownSignal();
    const app = createWebApp({
      modules: installedModules,
      catalogs: readCatalogs(catalogTrees),
      config,
      pool,
      logger,
      discord: createDiscordLogin({
        clientId: config.discordClientId,
        clientSecret: config.discordClientSecret,
        redirectUri: redirectUriOf(config.publicUrl),
      }),
      clock: Date.now,
    });
    await app.listen({ host: config.host, port: config.port });
    const health = await startHealthServer(config.healthPort, {
      database: () => pingDatabase(pool),
      listener: () => app.server.listening,
    });
    logger.info('process.ready');
    await stopRequested;
    logger.info('process.stopping');
    // Waits for the sign-ins still running, so that their tokens are revoked.
    await app.close();
    await health.close();
  } finally {
    await pool.end();
  }
});
