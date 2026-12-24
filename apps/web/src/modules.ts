import { sharedCatalogDirectory } from '@empirecommunity/bot-i18n';
import { sampleManifest } from '@empirecommunity/bot-modules/sample';

// Installed modules: an explicit list, the same as in apps/bot and apps/migrate (docs/contracts/packages.md, section 5).
export const installedModules = [{ manifest: sampleManifest }] as const;

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
