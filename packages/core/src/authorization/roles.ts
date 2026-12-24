import type { FactRole } from '@empirecommunity/bot-contracts';

import {
  ALL_PERMISSIONS,
  DANGEROUS,
  DANGEROUS_PERMISSIONS,
  KNOWN_PERMISSIONS,
  VIEW_AND_SPEAK,
} from './permissions.js';

export type Roles = ReadonlyMap<string, FactRole>;

/** Server-wide permissions: those of @everyone and of the roles held. A role the mirror lacks gives none. */
export function effectivePermissions(roles: Roles, guildId: string, held: readonly string[]): bigint {
  const all = [guildId, ...held].reduce((bits, id) => bits | BigInt(roles.get(id)?.permissions ?? '0'), 0n);
  return (all & DANGEROUS_PERMISSIONS.Administrator) === 0n ? all : ALL_PERMISSIONS;
}

/** The highest position among the roles the mirror knows; @everyone is 0. For the actor and the bot. */
export function highestPosition(roles: Roles, held: readonly string[]): number {
  return Math.max(0, ...held.map((id) => roles.get(id)?.position ?? 0));
}

/** The same for a target, or null when one of its roles is unknown and so could be higher than any. */
export function targetPosition(roles: Roles, held: readonly string[]): number | null {
  return held.every((id) => roles.has(id)) ? highestPosition(roles, held) : null;
}

/** How a role is given (docs/contracts/permissions.md, "Role contents"). */
export type Giving = 'staff' | 'self' | 'verification' | 'rule';

export interface RoleContents {
  readonly permissions: bigint;
  /** What the channel overwrites the bot can see allow the role. */
  readonly overwriteAllows: bigint;
}

/**
 * Whether what the role carries lets it be given this way. `holder` is what the one whose permissions count already
 * has: the staff member who orders it, or the member who receives it. A bot rule counts none.
 */
export function mayCarry(giving: Giving, role: RoleContents, holder: bigint): boolean {
  if (giving === 'staff') return ((role.permissions | (role.overwriteAllows & DANGEROUS)) & ~holder) === 0n;
  // What the bot does not know counts as dangerous.
  if (((role.permissions | role.overwriteAllows) & (DANGEROUS | ~KNOWN_PERMISSIONS)) !== 0n) return false;
  if (giving === 'self') return (role.permissions & ~holder) === 0n;
  if (giving === 'verification') return (role.permissions & ~holder & ~VIEW_AND_SPEAK) === 0n;
  return true;
}
