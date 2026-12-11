import { sharedCatalogDirectory } from '@empirecommunity/bot-i18n';
import type { InstalledModule } from '@empirecommunity/bot-gateway';
import { sampleManifest } from '@empirecommunity/bot-modules/sample';
import { sampleBotPart } from '@empirecommunity/bot-modules/sample/bot';

// Installed modules: an explicit list, the same as in apps/migrate (docs/contracts/packages.md, section 5).
export const installed: readonly InstalledModule[] = [{ manifest: sampleManifest, bot: sampleBotPart }];

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
