import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import {
  AUTOMOD_DEFAULTS,
  AUTOMOD_MUTE_SECONDS,
  BAIT_BAN_SECONDS,
  FLOOD_LEVELS,
  type Level,
  type MuteChoice,
} from '@empirecommunity/bot-domain';
import { z } from 'zod';

import { automodData } from './data.js';

/** The bait channel, floods and repeated messages (docs/contracts/messages.md). Off until staff turn it on. */

export const MAX_EXEMPT = 25;
export const LEVELS = ['off', ...Object.keys(FLOOD_LEVELS)] as Level[];
export const MUTE_CHOICES = Object.keys(AUTOMOD_MUTE_SECONDS) as MuteChoice[];
export const BAN_CHOICES = Object.keys(BAIT_BAN_SECONDS) as (keyof typeof BAIT_BAN_SECONDS)[];

const snowflake = z.string().regex(/^[0-9]{1,20}$/);
const ids = z.array(snowflake).max(MAX_EXEMPT);
const counting = z.strictObject({
  level: z.literal(LEVELS),
  action: z.literal(['delete', 'mute']),
  mute: z.literal(MUTE_CHOICES),
});

export const automodSettingsSchema = z.strictObject({
  flood: counting,
  repeated: counting,
  bait: z.strictObject({
    channelId: snowflake.nullable(),
    action: z.literal(['mute', 'ban']),
    mute: z.literal(MUTE_CHOICES),
    ban: z.literal(BAN_CHOICES),
  }),
  exemptRoleIds: ids,
  exemptChannelIds: ids,
});

// Every part of the settings screen asks again, and changes what it shows.
const SCREEN = { capability: 'automod.configure', command: 'automod.settings', defer: 'update' } as const;
const SELECTS = ['section', 'level', 'action', 'time', 'ban', 'channel', 'roles', 'channels'] as const;

export const automodManifest = {
  id: 'automod',
  // MessageContent only where the host asked for it; without it the repeated rule is off.
  intents: ['GuildMessages', 'MessageContent'],
  botPermissions: ['ViewChannel', 'ManageMessages', 'SendMessages', 'ModerateMembers', 'BanMembers'],
  capabilities: [{ key: 'automod.configure', sensitive: true }],
  systemOrigins: {
    'automod.flood': ['moderation.mute'],
    'automod.repeated': ['moderation.mute'],
    'automod.bait': ['moderation.mute', 'moderation.ban'],
  },
  commands: [{ key: 'automod.settings', capability: 'automod.configure', defer: 'ephemeral', cooldownSeconds: 3 }],
  components: [
    ...SELECTS.map((action) => ({ action, type: 'select' as const, ...SCREEN })),
    ...(['home', 'resume', 'confirm'] as const).map((action) => ({ action, type: 'button' as const, ...SCREEN })),
  ],
  settings: {
    version: 1,
    schema: automodSettingsSchema,
    defaults: { ...AUTOMOD_DEFAULTS },
    upgrade: (data: unknown) => data,
    capability: 'automod.configure',
    announce: ['flood', 'repeated', 'bait', 'exemptRoleIds', 'exemptChannelIds'],
    powerRoles: ['exemptRoleIds'],
  },
  data: automodData,
} satisfies ModuleManifest;
