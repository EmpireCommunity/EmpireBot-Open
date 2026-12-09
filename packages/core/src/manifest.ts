import type { ModuleManifest } from '@empirecommunity/bot-contracts';

/**
 * The core's own queues and intents are declared like those of a module. The id "core" is reserved. GuildMembers is
 * privileged: the Developer Portal must have the Server Members Intent turned on.
 */
export const coreManifest = {
  id: 'core',
  intents: ['Guilds', 'GuildMembers'],
  capabilities: [
    { key: 'core.setup', sensitive: false },
    { key: 'core.modules.manage', sensitive: false },
    { key: 'core.permissions.manage', sensitive: true },
    { key: 'core.panel.access', sensitive: false },
    { key: 'core.audit.read', sensitive: false },
    { key: 'core.members.block', sensitive: true },
  ],
} as const satisfies ModuleManifest;
