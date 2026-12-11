import {
  connectionSettings,
  coreManifest,
  createLogger,
  loadMigrateConfig,
  runProcess,
} from '@empirecommunity/bot-core';
import { migrate } from '@empirecommunity/bot-core/queues';
import { sharedMigrations } from '@empirecommunity/bot-db';
import { sampleManifest } from '@empirecommunity/bot-modules/sample';

// Installed modules: an explicit list, the same as in apps/bot. Manifests only (docs/contracts/packages.md).
const manifests = [coreManifest, sampleManifest];

await runProcess('migrate', async () => {
  const config = loadMigrateConfig();
  const logger = createLogger('migrate', config.logLevel);
  await migrate({
    connection: connectionSettings('migrate', config.database),
    series: [sharedMigrations],
    manifests,
    memberGraceDays: config.memberGraceDays,
    logger,
  });
});
