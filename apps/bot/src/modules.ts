import type { ModerationService } from '@empirecommunity/bot-domain';
import type { InstalledModule } from '@empirecommunity/bot-gateway';
import { sharedCatalogDirectory } from '@empirecommunity/bot-i18n';
import { moderationManifest } from '@empirecommunity/bot-modules/moderation';
import { moderationBotPart } from '@empirecommunity/bot-modules/moderation/bot';
import { sampleDataManifest } from '@empirecommunity/bot-modules/sample';

// Installed modules: an explicit list, the same as in apps/migrate (docs/contracts/packages.md, section 5).
export const installedModules = (moderation: ModerationService): readonly InstalledModule[] => [
  { manifest: sampleDataManifest },
  { manifest: moderationManifest, bot: moderationBotPart(moderation) },
];

/** For what needs no bot part, such as the command deploy. */
export const installedManifests = [sampleDataManifest, moderationManifest] as const;

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
