import type { ModuleManifest } from '@empirecommunity/bot-contracts';

import { automodData } from './data.js';

/** Automod (docs/contracts/messages.md). Only what it holds about people is installed: no rule runs yet. */
export const automodDataManifest = { id: 'automod', data: automodData } satisfies ModuleManifest;
