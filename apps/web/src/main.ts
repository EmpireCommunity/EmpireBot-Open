import {
  createLogger,
  guardProcess,
  loadWebConfig,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
} from '@empirecommunity/bot-core';
import { pingDatabase } from '@empirecommunity/bot-db';
import { readCatalogs } from '@empirecommunity/bot-i18n';
import { createDiscordLogin, createWebApp, redirectUriOf } from '@empirecommunity/bot-web';

import { catalogTrees, installedModules } from './modules.js';
import { serve } from './serve.js';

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
    const { host, port, healthPort } = config;
    await serve({ app, host, port, healthPort, database: () => pingDatabase(pool), logger, stopRequested });
  } finally {
    await pool.end();
  }
});
