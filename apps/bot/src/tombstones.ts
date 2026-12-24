/** One-shot: node apps/bot/dist/tombstones.js (export <file> | apply <file>) */
import {
  coreManifest,
  createDataService,
  createLogger,
  guardProcess,
  loadBotConfig,
  openApplicationDatabase,
  runProcess,
} from '@empirecommunity/bot-core';
import { databaseNow } from '@empirecommunity/bot-db';

import { installedManifests } from './modules.js';
import { parseTombstoneArguments, runTombstones } from './tombstone-file.js';

guardProcess('bot');
await runProcess('bot', async () => {
  const args = parseTombstoneArguments(process.argv.slice(2));
  const config = loadBotConfig();
  const logger = createLogger('bot', config.logLevel);
  const pool = await openApplicationDatabase('bot', config.database, logger);
  try {
    const data = createDataService({
      pool,
      manifests: [coreManifest, ...installedManifests],
      pseudonymKey: config.pseudonymKey,
      tombstoneDays: config.tombstoneDays,
      // Applying runs each deletion here and now: nothing is queued.
      enqueueErase: () => Promise.reject(new Error('this command queues nothing')),
      logger,
    });
    const options = { retentionDays: config.tombstoneDays, now: () => databaseNow(pool) };
    const count = await runTombstones(data, args, options);
    logger.info(`tombstones.${args.command}`, { count });
  } finally {
    await pool.end();
  }
});
