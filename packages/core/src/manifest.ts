import { type CommandDeclaration, type ModuleManifest, SUPPORTED_LOCALES } from '@empirecommunity/bot-contracts';
import { z } from 'zod';

import { coreData } from './data/core-data.js';

/** What a server stores for the core: its language, when staff chose one. */
export const coreSettingsSchema = z.object({ locale: z.enum(SUPPORTED_LOCALES).optional() });

/** The choices of /bot block, in seconds; null lasts until staff unblock. */
export const BLOCK_DURATIONS = { '1h': 3600, '1d': 86_400, '7d': 604_800, '30d': 2_592_000, permanent: null } as const;

const staffCommand = <Key extends string>(key: Key, capability: string) =>
  ({ key, capability, defer: 'ephemeral' }) as const satisfies CommandDeclaration;

const member = { name: 'member', type: 'user', required: true } as const;

// Every component updates the screen it is on, and obeys the rules of the command that opened it.
const screen = (command: string, capability: string, type: 'button' | 'select', actions: readonly string[]) =>
  actions.map((action) => ({ action, type, capability, command, defer: 'update' }) as const);

const modules = ['core.modules', 'core.modules.manage'] as const;
const language = ['core.language', 'core.modules.manage'] as const;
const alerts = ['core.alerts', 'core.permissions.manage'] as const;
const permissions = ['core.permissions', 'core.permissions.manage'] as const;

/**
 * The core's own queues and intents are declared like those of a module. The id "core" is reserved; its slash command
 * is /bot. GuildMembers is privileged: the Developer Portal must have the Server Members Intent turned on.
 */
export const coreManifest = {
  id: 'core',
  intents: ['Guilds', 'GuildMembers'],
  // To post the change alerts in the channel staff chose.
  botPermissions: ['ViewChannel', 'SendMessages'],
  // A confirmed deletion, and the daily retention purge.
  queues: [
    { name: 'core.erase', options: { retryLimit: 10, retryDelay: 30, retryBackoff: true } },
    { name: 'core.purge', options: { retryLimit: 3, retryDelay: 300, retryBackoff: true } },
  ],
  data: coreData,
  capabilities: [
    { key: 'core.setup', sensitive: false },
    { key: 'core.modules.manage', sensitive: false },
    { key: 'core.permissions.manage', sensitive: true },
    { key: 'core.panel.access', sensitive: false },
    { key: 'core.audit.read', sensitive: false },
    { key: 'core.members.block', sensitive: true },
  ],
  commands: [
    // Public: a member reaches their own data whatever the server set (authorization/exemptions.ts).
    { key: 'core.data.export', public: true, defer: 'ephemeral', cooldownSeconds: 3 },
    { key: 'core.data.delete', public: true, defer: 'ephemeral', cooldownSeconds: 3 },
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
    staffCommand(...modules),
    staffCommand(...language),
    staffCommand(...permissions),
    staffCommand(...alerts),
    {
      ...staffCommand('core.block', 'core.members.block'),
      options: [
        member,
        { name: 'reason', type: 'string', required: true, maxLength: 512 },
        { name: 'duration', type: 'string', choices: Object.keys(BLOCK_DURATIONS) },
      ],
    },
    { ...staffCommand('core.unblock', 'core.members.block'), options: [member] },
    // Only the server owner: the service checks it.
    {
      ...staffCommand('core.unsuspend', 'core.permissions.manage'),
      options: [{ name: 'user', type: 'user', required: true }],
    },
  ],
  components: [
    { action: 'data-confirm', type: 'button', public: true, command: 'core.data.delete', defer: 'update' },
    ...screen(...modules, 'select', ['module-pick']),
    ...screen(...modules, 'button', ['module-page']),
    ...screen(...language, 'button', ['language-set']),
    ...screen(...alerts, 'select', ['alerts-channel']),
    ...screen(...alerts, 'button', ['alerts-off']),
    ...screen(...permissions, 'button', ['perm-home', 'perm-page', 'perm-open', 'perm-clean', 'perm-cooldown', 'perm-confirm']),
    ...screen(...permissions, 'select', [
      'perm-capability',
      'perm-command',
      'perm-allow',
      'perm-deny',
      'perm-allow-channel',
      'perm-deny-channel',
      'perm-seconds',
      'perm-cooldown-role',
      'perm-cooldown-channel',
    ]),
  ],
  settings: {
    version: 1,
    schema: coreSettingsSchema,
    defaults: {},
    upgrade: (data: unknown) => data,
    capability: 'core.modules.manage',
  },
} satisfies ModuleManifest;
