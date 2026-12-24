import { sharedCatalogDirectory } from '@empirecommunity/bot-i18n';
import { moderationManifest } from '@empirecommunity/bot-modules/moderation';
import { sampleDataManifest } from '@empirecommunity/bot-modules/sample';

// Installed modules: an explicit list, the same as in apps/bot and apps/migrate (docs/contracts/packages.md, section 5).
export const installedModules = [{ manifest: sampleDataManifest }, { manifest: moderationManifest }] as const;

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
