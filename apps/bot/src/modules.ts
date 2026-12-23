import { type Pool, recordGreeting } from '@empirecommunity/bot-db';
import type { InstalledModule } from '@empirecommunity/bot-gateway';
import { sharedCatalogDirectory } from '@empirecommunity/bot-i18n';
import { sampleManifest } from '@empirecommunity/bot-modules/sample';
import { sampleBotPart } from '@empirecommunity/bot-modules/sample/bot';

// Installed modules: an explicit list, the same as in apps/migrate (docs/contracts/packages.md, section 5).
export const installedModules = (pool: Pick<Pool, 'query'>): readonly InstalledModule[] => [
  { manifest: sampleManifest, bot: sampleBotPart({ greeted: (person) => recordGreeting(pool, person) }) },
];

/** For what needs no bot part, such as the command deploy. */
export const installedManifests = [sampleManifest] as const;

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
