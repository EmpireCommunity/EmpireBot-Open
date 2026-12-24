import type { ModuleManifest } from '@empirecommunity/bot-contracts';

import { moderationData } from './data.js';

/** Ban, kick, mute and warn, their undo and history (docs/contracts/moderation.md). Off until staff turn it on. */

export const MUTE_SECONDS = {
  '1m': 60,
  '10m': 600,
  '1h': 3600,
  '1d': 86_400,
  '1w': 604_800,
  '28d': 2_419_200,
} as const;

/** How long a temporary ban lasts; a ban with none is permanent. */
export const BAN_SECONDS = {
  '1h': 3600,
  '1d': 86_400,
  '3d': 259_200,
  '1w': 604_800,
  '2w': 1_209_600,
  '30d': 2_592_000,
  '90d': 7_776_000,
} as const;

/** How much of a banned member's recent messages Discord deletes. */
export const DELETE_SECONDS = { none: 0, '1h': 3600, '1d': 86_400, '7d': 604_800 } as const;

const user = { name: 'user', type: 'user', required: true } as const;
const reason = { name: 'reason', type: 'string', required: true, minLength: 1, maxLength: 512 } as const;

const command = <Key extends string>(key: Key, capability: string) =>
  ({ key: `moderation.${key}`, capability: `moderation.${capability}`, defer: 'ephemeral', cooldownSeconds: 3 }) as const;

export const moderationManifest = {
  id: 'moderation',
  botPermissions: ['BanMembers', 'KickMembers', 'ModerateMembers'],
  capabilities: [
    { key: 'moderation.ban', sensitive: true },
    { key: 'moderation.kick', sensitive: true },
    { key: 'moderation.mute', sensitive: true },
    { key: 'moderation.warn', sensitive: true },
    { key: 'moderation.history', sensitive: false },
  ],
  // Lifting a temporary ban at its end is the only thing done without a person.
  systemOrigins: { 'moderation.expiry': ['moderation.ban'] },
  commands: [
    {
      ...command('ban', 'ban'),
      options: [
        user,
        reason,
        { name: 'duration', type: 'string', choices: Object.keys(BAN_SECONDS) },
        { name: 'delete', type: 'string', choices: Object.keys(DELETE_SECONDS) },
      ],
    },
    { ...command('unban', 'ban'), options: [user, reason] },
    { ...command('kick', 'kick'), options: [user, reason] },
    {
      ...command('mute', 'mute'),
      options: [user, { name: 'duration', type: 'string', required: true, choices: Object.keys(MUTE_SECONDS) }, reason],
    },
    { ...command('unmute', 'mute'), options: [user, reason] },
    { ...command('warn', 'warn'), options: [user, reason] },
    { ...command('unwarn', 'warn'), options: [{ name: 'case', type: 'integer', required: true, minValue: 1, maxValue: 2_147_483_647 }, reason] },
    {
      ...command('history', 'history'),
      options: [user, { name: 'page', type: 'integer', minValue: 1, maxValue: 1_000_000 }],
    },
  ],
  // Run by the app, whether the module is on or off for recovery.
  queues: [
    { name: 'moderation.recover', options: { retryLimit: 0 } },
    { name: 'moderation.reconcile', options: { retryLimit: 0 } },
    { name: 'moderation.expire', options: { retryLimit: 0 } },
  ],
  data: moderationData,
} satisfies ModuleManifest;
