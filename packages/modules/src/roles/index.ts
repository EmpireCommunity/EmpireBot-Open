import { type ModuleManifest, NO_MEMBER_DATA } from '@empirecommunity/bot-contracts';
import { z } from 'zod';

/** Roles that members get by themselves or from staff (docs/contracts/joining-roles.md). Off until staff turn it on. */

export const MAX_JOIN_ROLES = 3;

const snowflake = z.string().regex(/^[0-9]{1,20}$/);

export const rolesSettingsSchema = z
  .strictObject({
    joinRoleIds: z
      .array(snowflake)
      .max(MAX_JOIN_ROLES)
      .refine((ids) => new Set(ids).size === ids.length, 'a role appears twice'),
    verificationRoleId: snowflake.nullable(),
  })
  // Otherwise it would be had without the verification.
  .refine(
    ({ joinRoleIds, verificationRoleId }) => !joinRoleIds.includes(verificationRoleId ?? ''),
    'the verification role is no join role',
  );

export const rolesManifest = {
  id: 'roles',
  botPermissions: ['ManageRoles'],
  capabilities: [
    { key: 'roles.assign', sensitive: true },
    { key: 'roles.configure', sensitive: true },
  ],
  systemOrigins: { 'roles.join': ['roles.assign'], 'roles.expiry': ['roles.assign'] },
  settings: {
    version: 1,
    schema: rolesSettingsSchema,
    defaults: { joinRoleIds: [], verificationRoleId: null },
    upgrade: (data: unknown) => data,
    capability: 'roles.configure',
    announce: ['joinRoleIds', 'verificationRoleId'],
    selfRoles: { joinRoleIds: 'join', verificationRoleId: 'verification' },
  },
  // Settings hold role ids, never member ids.
  data: NO_MEMBER_DATA,
} satisfies ModuleManifest;
