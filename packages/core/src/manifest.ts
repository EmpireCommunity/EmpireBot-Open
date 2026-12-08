import type { ModuleManifest } from '@empirecommunity/bot-contracts';

/** The core's own queues are declared like those of a module. The id "core" is reserved. */
export const coreManifest = { id: 'core' } as const satisfies ModuleManifest;
