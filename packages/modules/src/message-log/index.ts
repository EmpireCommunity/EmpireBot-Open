import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { z } from 'zod';

import { messageLogData } from './data.js';

/** The message log (docs/contracts/messages.md): what a removed or edited message said. Off until staff turn it on. */

export const MAX_IGNORED = 25;
export const MAX_ADDRESS = 200;

const snowflake = z.string().regex(/^[0-9]{1,20}$/);
const isAddress = (value: string) =>
  value === '' || (/^\S+$/.test(value) && URL.canParse(value) && new URL(value).protocol === 'https:');

/** The database reads these keys as stored (messages.md, "Settings"): a new version changes those reads with them. */
export const messageLogSettingsSchema = z.strictObject({
  privacyPolicyUrl: z.string().max(MAX_ADDRESS).refine(isAddress, 'an https address'),
  noticeChannelId: snowflake.nullable(),
  ignoredChannelIds: z.array(snowflake).max(MAX_IGNORED),
  recordedSince: z.iso.datetime().optional(),
});

const ephemeral = { defer: 'ephemeral', cooldownSeconds: 3 } as const;
const configure = { capability: 'message-log.configure', command: 'message-log.settings' } as const;

export const messageLogManifest = {
  id: 'message-log',
  intents: ['GuildMessages', 'MessageContent'],
  botPermissions: ['ViewChannel', 'SendMessages'],
  capabilities: [
    { key: 'message-log.read', sensitive: true },
    { key: 'message-log.configure', sensitive: true },
  ],
  commands: [
    { key: 'message-log.settings', capability: 'message-log.configure', ...ephemeral },
    {
      key: 'message-log.show',
      capability: 'message-log.read',
      ...ephemeral,
      // An id or a link.
      options: [{ name: 'message', type: 'string', required: true, maxLength: 100 }],
    },
    {
      key: 'message-log.list',
      capability: 'message-log.read',
      ...ephemeral,
      options: [
        { name: 'user', type: 'user' },
        { name: 'channel', type: 'channel' },
        { name: 'page', type: 'integer', minValue: 1, maxValue: 1_000_000 },
      ],
    },
  ],
  components: [
    { action: 'notice-channel', type: 'select', defer: 'update', ...configure },
    { action: 'ignored-channels', type: 'select', defer: 'update', ...configure },
    { action: 'address', type: 'button', ...configure },
    {
      action: 'address-form',
      type: 'modal',
      defer: 'ephemeral',
      ...configure,
      fields: [{ id: 'url', style: 'short', maxLength: MAX_ADDRESS }],
    },
  ],
  settings: {
    version: 1,
    schema: messageLogSettingsSchema,
    defaults: { privacyPolicyUrl: '', noticeChannelId: null, ignoredChannelIds: [] },
    upgrade: (data: unknown) => data,
    capability: 'message-log.configure',
    announce: ['privacyPolicyUrl', 'noticeChannelId', 'ignoredChannelIds'],
  },
  data: messageLogData,
} satisfies ModuleManifest;
