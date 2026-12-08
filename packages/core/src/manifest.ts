import type { ModuleManifest } from '@empirecommunity/bot-contracts';

/**
 * The core's own queues and intents are declared like those of a module. The id "core" is reserved. GuildMembers is
 * privileged: the Developer Portal must have the Server Members Intent turned on.
 */
export const coreManifest = { id: 'core', intents: ['Guilds', 'GuildMembers'] } as const satisfies ModuleManifest;
