import type { ModerationService } from '@empirecommunity/bot-domain';
import type { InstalledModule } from '@empirecommunity/bot-gateway';
import { sharedCatalogDirectory } from '@empirecommunity/bot-i18n';
import { automodManifest } from '@empirecommunity/bot-modules/automod';
import { automodBotPart, type AutomodServices } from '@empirecommunity/bot-modules/automod/bot';
import { messageLogDataManifest } from '@empirecommunity/bot-modules/message-log';
import { moderationManifest } from '@empirecommunity/bot-modules/moderation';
import { moderationBotPart } from '@empirecommunity/bot-modules/moderation/bot';
import { rolesManifest } from '@empirecommunity/bot-modules/roles';
import { type RoleServices, rolesBotPart } from '@empirecommunity/bot-modules/roles/bot';
import { sampleDataManifest } from '@empirecommunity/bot-modules/sample';

// Installed modules: an explicit list, the same as in apps/migrate (docs/contracts/packages.md, section 5).
export const installedModules = (
  moderation: ModerationService,
  roles: RoleServices,
  automod: AutomodServices,
): readonly InstalledModule[] => [
  { manifest: sampleDataManifest },
  { manifest: moderationManifest, bot: moderationBotPart(moderation) },
  { manifest: rolesManifest, bot: rolesBotPart(roles) },
  { manifest: automodManifest, bot: automodBotPart(automod) },
  // Its data only, so that it is exported, erased and purged: no server can turn it on yet.
  { manifest: messageLogDataManifest },
];

/** For what needs no bot part, such as the command deploy. */
export const installedManifests = [
  sampleDataManifest,
  moderationManifest,
  rolesManifest,
  automodManifest,
  messageLogDataManifest,
] as const;

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
