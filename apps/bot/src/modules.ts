import type { MessageLogService, ModerationService } from '@empirecommunity/bot-domain';
import type { InstalledModule } from '@empirecommunity/bot-gateway';
import { sharedCatalogDirectory } from '@empirecommunity/bot-i18n';
import { automodDataManifest } from '@empirecommunity/bot-modules/automod';
import { messageLogManifest } from '@empirecommunity/bot-modules/message-log';
import { messageLogBotPart } from '@empirecommunity/bot-modules/message-log/bot';
import { moderationManifest } from '@empirecommunity/bot-modules/moderation';
import { moderationBotPart } from '@empirecommunity/bot-modules/moderation/bot';
import { sampleDataManifest } from '@empirecommunity/bot-modules/sample';

// Installed modules: an explicit list, the same as in apps/migrate (docs/contracts/packages.md, section 5).
export const installedModules = (
  moderation: ModerationService,
  messageLog: MessageLogService,
): readonly InstalledModule[] => [
  { manifest: sampleDataManifest },
  { manifest: moderationManifest, bot: moderationBotPart(moderation) },
  { manifest: messageLogManifest, bot: messageLogBotPart(messageLog) },
  // Its data only, so that it is exported, erased and purged: no server can turn it on yet.
  { manifest: automodDataManifest },
];

/** For what needs no bot part, such as the command deploy. */
export const installedManifests = [
  sampleDataManifest,
  moderationManifest,
  messageLogManifest,
  automodDataManifest,
] as const;

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
