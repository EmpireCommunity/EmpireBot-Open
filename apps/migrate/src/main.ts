import {
  connectionSettings,
  coreManifest,
  createLogger,
  loadMigrateConfig,
  runProcess,
} from '@empirecommunity/bot-core';
import { migrate } from '@empirecommunity/bot-core/queues';
import { sampleMigrations, sharedMigrations } from '@empirecommunity/bot-db';
import { automodDataManifest } from '@empirecommunity/bot-modules/automod';
import { messageLogDataManifest } from '@empirecommunity/bot-modules/message-log';
import { moderationManifest } from '@empirecommunity/bot-modules/moderation';
import { rolesManifest } from '@empirecommunity/bot-modules/roles';
import { sampleDataManifest } from '@empirecommunity/bot-modules/sample';
import { welcomeManifest } from '@empirecommunity/bot-modules/welcome';

// Installed modules: an explicit list, the same as in apps/bot. Manifests only (docs/contracts/packages.md).
const manifests = [
  coreManifest,
  sampleDataManifest,
  moderationManifest,
  rolesManifest,
  welcomeManifest,
  messageLogDataManifest,
  automodDataManifest,
];

await runProcess('migrate', async () => {
  const config = loadMigrateConfig();
  const logger = createLogger('migrate', config.logLevel);
  await migrate({
    connection: connectionSettings('migrate', config.database),
    // The series of each installed module that has tables of its own.
    series: [sharedMigrations, sampleMigrations],
    manifests,
    memberGraceDays: config.memberGraceDays,
    caseRetentionDays: config.caseRetentionDays,
    caseLinkDays: config.caseLinkDays,
    messageLogRetentionDays: config.messageLogRetentionDays,
    logger,
  });
});
