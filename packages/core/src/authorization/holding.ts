import type { GrantEntry } from '@empirecommunity/bot-contracts';

import { DANGEROUS_PERMISSIONS } from './permissions.js';
import { effectivePermissions, type Roles } from './roles.js';
import { isSetupCapability } from './setup.js';

export interface Held {
  readonly guildId: string;
  readonly roles: Roles;
  /** Those of the person; @everyone is added here. */
  readonly roleIds: readonly string[];
  readonly grants: readonly GrantEntry[];
}

/**
 * Whether a person who is not the owner holds a capability (docs/contracts/permissions.md, "Changing grants and
 * command rules"): a role of theirs is granted it and none is denied it, or, for a setup capability, they have
 * Administrator or Manage Server. Command rules and channels do not count.
 */
export function holdsCapability({ guildId, roles, roleIds, grants }: Held, capability: string): boolean {
  const { Administrator, ManageGuild } = DANGEROUS_PERMISSIONS;
  const permissions = effectivePermissions(roles, guildId, roleIds);
  if (isSetupCapability(capability) && (permissions & (Administrator | ManageGuild)) !== 0n) return true;
  const held = [guildId, ...roleIds];
  const own = grants.filter((grant) => grant.capability === capability && held.includes(grant.roleId));
  return own.length > 0 && own.every(({ effect }) => effect === 'allow');
}
