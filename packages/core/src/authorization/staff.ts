import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { loadStaffFacts, type Pool, type StaffMemberFacts, type StaffServer } from '@empirecommunity/bot-db';

import { holdsCapability } from './holding.js';
import { STAFF_PERMISSIONS } from './permissions.js';

/** A staff role: one with a permission of the STAFF list or granted a sensitive capability. @everyone is none. */
export const isStaffRole = (guildId: string, roleId: string, permissions: bigint | string, granted: boolean): boolean =>
  roleId !== guildId && (granted || (BigInt(permissions) & STAFF_PERMISSIONS) !== 0n);

/**
 * Who is staff in a server (docs/contracts/permissions.md, "Staff roles"): the list every contract means by "staff
 * role". `grantedRoleIds` are those granted a sensitive capability. A role nobody can resolve counts, as it may be any.
 */
export function isStaffMember(guildId: string, userId: string, facts: StaffMemberFacts): boolean {
  if (userId === facts.ownerId) return true;
  if (facts.suspended) return false;
  const roles = new Map(facts.roles.map((role) => [role.roleId, BigInt(role.permissions)]));
  const granted = new Set(facts.grantedRoleIds);
  return facts.roleIds.some((roleId) => {
    if (roleId === guildId) return false;
    const permissions = roles.get(roleId);
    return permissions === undefined || isStaffRole(guildId, roleId, permissions, granted.has(roleId));
  });
}

/**
 * Who the two-factor verification page records (docs/contracts/panel.md, "Eligibility"). The record gives nothing by
 * itself: authorize still checks roles and capabilities at every action.
 */

/** `try_later`: no fresh server makes them eligible, and some server cannot be read now. */
export type StaffHolding = 'held' | 'not_held' | 'try_later';

export interface StaffHoldingOptions {
  readonly pool: Pick<Pool, 'query'>;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
}

const PANEL_ACCESS = 'core.panel.access';

function capabilitiesOf(manifests: readonly ModuleManifest[]): string[] {
  const sensitive = manifests
    .flatMap((manifest) => manifest.capabilities ?? [])
    .filter((capability) => capability.sensitive)
    .map(({ key }) => key);
  return [...new Set([PANEL_ACCESS, ...sensitive])];
}

function holdsAny(server: StaffServer, userId: string, capabilities: readonly string[]): boolean {
  if (server.ownerId === userId) return true;
  const roles = new Map(server.roles.map((role) => [role.roleId, role]));
  return capabilities.some((capability) => holdsCapability({ ...server, roles }, capability));
}

/** Whether the person holds panel access or a sensitive capability in some server, read from the mirror. */
export async function holdsStaffCapability(
  { pool, manifests }: StaffHoldingOptions,
  userId: string,
): Promise<StaffHolding> {
  const capabilities = capabilitiesOf(manifests);
  const { unfresh, servers } = await loadStaffFacts(pool, userId, capabilities);
  if (servers.some((server) => holdsAny(server, userId, capabilities))) return 'held';
  return unfresh ? 'try_later' : 'not_held';
}
