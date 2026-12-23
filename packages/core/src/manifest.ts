import { type ModuleManifest, SUPPORTED_LOCALES } from '@empirecommunity/bot-contracts';
import { z } from 'zod';

/** What a server stores for the core: its language, when staff chose one. */
export const coreSettingsSchema = z.object({ locale: z.enum(SUPPORTED_LOCALES).optional() });

/**
 * The core's own queues and intents are declared like those of a module. The id "core" is reserved; its slash command
 * is /bot. GuildMembers is privileged: the Developer Portal must have the Server Members Intent turned on.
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
  commands: [
    {
      key: 'core.preferences',
      public: true,
      defer: 'ephemeral',
      cooldownSeconds: 3,
      options: [
        { name: 'language', type: 'string', choices: ['pt-BR', 'en', 'auto'] },
        { name: 'gender', type: 'string', choices: ['female', 'male', 'none'] },
      ],
    },
  ],
  settings: {
    version: 1,
    schema: coreSettingsSchema,
    defaults: {},
    upgrade: (data: unknown) => data,
    capability: 'core.modules.manage',
  },
} satisfies ModuleManifest;
