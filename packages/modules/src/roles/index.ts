import { type ModuleManifest, NO_MEMBER_DATA } from '@empirecommunity/bot-contracts';
import { z } from 'zod';

/** Roles that members get by themselves or from staff (docs/contracts/joining-roles.md). Off until staff turn it on. */

export const MAX_JOIN_ROLES = 3;
/** Youngest account that may verify, in days; 0 is none. */
export const ACCOUNT_AGE_DAYS = [0, 1, 7, 30] as const;

const snowflake = z.string().regex(/^[0-9]{1,20}$/);

// Every part of the settings screen asks again, and changes what it shows.
const SCREEN = { capability: 'roles.configure', command: 'roles.settings', defer: 'update' } as const;

export const rolesSettingsSchema = z
  .strictObject({
    joinRoleIds: z
      .array(snowflake)
      .max(MAX_JOIN_ROLES)
      .refine((ids) => new Set(ids).size === ids.length, 'a role appears twice'),
    verificationRoleId: snowflake.nullable(),
    verificationChannelId: snowflake.nullable().default(null),
    /** The message the bot posted: only a click on it is accepted. */
    verificationMessageId: snowflake.nullable().default(null),
    minAccountAgeDays: z.literal(ACCOUNT_AGE_DAYS).default(0),
    raidPause: z.boolean().default(true),
    /** When the join roles were last chosen: a join found late counts only after this. */
    joinRolesSince: z.iso.datetime().nullable().default(null),
  })
  // Otherwise it would be had without the verification.
  .refine(
    ({ joinRoleIds, verificationRoleId }) => !joinRoleIds.includes(verificationRoleId ?? ''),
    'the verification role is no join role',
  );

export const rolesManifest = {
  id: 'roles',
  botPermissions: ['ManageRoles', 'ViewChannel', 'SendMessages'],
  capabilities: [
    { key: 'roles.assign', sensitive: true },
    { key: 'roles.configure', sensitive: true },
  ],
  systemOrigins: { 'roles.join': ['roles.assign'], 'roles.expiry': ['roles.assign'] },
  commands: [
    { key: 'roles.settings', capability: 'roles.configure', defer: 'ephemeral', cooldownSeconds: 3 },
    { key: 'roles.verify', public: true, defer: 'ephemeral', cooldownSeconds: 3 },
  ],
  components: [
    { action: 'verify', type: 'button', public: true, command: 'roles.verify', defer: 'ephemeral' },
    ...(['join', 'role', 'channel', 'age'] as const).map((action) => ({ action, type: 'select' as const, ...SCREEN })),
    ...(['raid', 'post', 'confirm', 'back'] as const).map((action) => ({ action, type: 'button' as const, ...SCREEN })),
  ],
  settings: {
    version: 1,
    schema: rolesSettingsSchema,
    defaults: {
      joinRoleIds: [],
      verificationRoleId: null,
      verificationChannelId: null,
      verificationMessageId: null,
      minAccountAgeDays: 0,
      raidPause: true,
      joinRolesSince: null,
    },
    upgrade: (data: unknown) => data,
    capability: 'roles.configure',
    // Every key staff choose: the other two are written by the bot.
    announce: ['joinRoleIds', 'verificationRoleId', 'verificationChannelId', 'minAccountAgeDays', 'raidPause'],
    selfRoles: { joinRoleIds: 'join', verificationRoleId: 'verification' },
  },
  // Settings hold role ids, never member ids.
  data: NO_MEMBER_DATA,
} satisfies ModuleManifest;
