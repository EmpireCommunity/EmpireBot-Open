import type { AuthorizationRequest, FactRole, GrantEntry, RoleTarget } from '@empirecommunity/bot-contracts';

import { holdsCapability } from './holding.js';
import { effectivePermissions, type Giving, highestPosition, mayCarry, type Roles, targetPosition } from './roles.js';
import type { Refusal } from './refusals.js';

/** What the checks on a target need to know, already read. */
export interface Standing {
  readonly guildId: string;
  readonly ownerId: string;
  readonly roles: Roles;
  readonly fresh: boolean;
  readonly bot: { readonly userId: string; readonly roleIds: readonly string[] } | null;
  /** Null for work the bot starts itself. */
  readonly actor: { readonly userId: string; readonly roleIds: readonly string[] } | null;
  /** The target's roles as the interaction delivered them. */
  readonly delivered: { readonly userId: string; readonly roleIds: readonly string[] } | null;
  /** The mirror's roles of a member, or undefined when it lists no such member. */
  readonly mirrored: (userId: string) => readonly string[] | undefined;
  readonly roleOverwriteAllows: readonly string[];
  readonly roleGrants: readonly GrantEntry[];
  readonly roleRestricts: boolean;
  /** The capabilities the target role counts as granted through `powerRoles`; null when a setting cannot be read. */
  readonly rolePower: readonly string[] | null;
}

type Bot = NonNullable<Standing['bot']>;
// The two origins that may change a role, and the one way each may (docs/contracts/permissions.md, "System origins").
const ORIGIN_CHANGES: ReadonlyMap<string, 'add' | 'remove'> = new Map([
  ['roles.join', 'add'],
  ['roles.expiry', 'remove'],
]);

// The interaction is newer than the mirror. Only a fresh mirror can say that a user is not a member.
function rolesOf(standing: Standing, userId: string): readonly string[] | null {
  if (standing.delivered?.userId === userId) return standing.delivered.roleIds;
  if (standing.actor?.userId === userId) return standing.actor.roleIds;
  return standing.fresh ? (standing.mirrored(userId) ?? []) : null;
}

const positionOf = (standing: Standing, userId: string): number | null => {
  const held = rolesOf(standing, userId);
  return held === null ? null : targetPosition(standing.roles, held);
};

const isAbove = (standing: Standing, held: readonly string[], position: number) =>
  highestPosition(standing.roles, held) > position;

function protectedTarget(standing: Standing, bot: Bot, userId: string): Refusal | null {
  if (userId === standing.ownerId) return 'target_owner';
  return userId === bot.userId ? 'target_bot' : null;
}

function onMember(standing: Standing, bot: Bot, userId: string): Refusal | null {
  const { actor, ownerId } = standing;
  if (userId === actor?.userId) return 'target_self';
  const shielded = protectedTarget(standing, bot, userId);
  if (shielded) return shielded;
  const position = positionOf(standing, userId);
  if (position === null) return 'permissions_unavailable';
  if (actor && actor.userId !== ownerId && !isAbove(standing, actor.roleIds, position)) return 'target_above_you';
  return isAbove(standing, bot.roleIds, position) ? null : 'target_above_bot';
}

// What the staff member who orders a role change may not do. The owner may do all of it.
function aboveStaff(standing: Standing, target: RoleTarget, rolePosition: number): Refusal | null {
  const { actor, ownerId } = standing;
  if (!actor || actor.userId === ownerId) return null;
  if (target.userId === actor.userId) return 'target_self';
  if (target.userId !== undefined) {
    const position = positionOf(standing, target.userId);
    if (position === null) return 'permissions_unavailable';
    if (!isAbove(standing, actor.roleIds, position)) return 'target_above_you';
  }
  return isAbove(standing, actor.roleIds, rolePosition) ? null : 'role_above_you';
}

// The capabilities the role carries into the bot: those granted to it and those a module's settings give it.
function carriedCapabilities(standing: Standing, roleId: string): readonly string[] | null {
  if (standing.rolePower === null) return null;
  const granted = standing.roleGrants.filter((grant) => grant.roleId === roleId && grant.effect === 'allow');
  return [...new Set([...granted.map(({ capability }) => capability), ...standing.rolePower])];
}

function contentsOf(standing: Standing, role: FactRole) {
  const overwriteAllows = standing.roleOverwriteAllows.reduce((bits, allow) => bits | BigInt(allow), 0n);
  return { permissions: BigInt(role.permissions), overwriteAllows };
}

// What a member gets by themselves, or a role is configured to be given that way: nothing dangerous, no capability.
function ofOwnAccord(standing: Standing, role: FactRole, giving: Giving, holder: bigint): Refusal | null {
  if (!mayCarry(giving, contentsOf(standing, role), holder)) return 'role_permissions';
  const carried = carriedCapabilities(standing, role.roleId);
  if (carried === null) return 'permissions_unavailable';
  return carried.length === 0 ? null : 'role_grants';
}

// What a staff member orders: all that the role carries is theirs already. The owner may order any role.
function onOrder(standing: Standing, role: FactRole): Refusal | null {
  const { actor, ownerId, guildId, roles } = standing;
  if (!actor) return 'denied';
  if (actor.userId === ownerId) return null;
  const holder = effectivePermissions(roles, guildId, actor.roleIds);
  if (!mayCarry('staff', contentsOf(standing, role), holder)) return 'role_permissions';
  const carried = carriedCapabilities(standing, role.roleId);
  if (carried === null) return 'permissions_unavailable';
  const held = { guildId, roles, roleIds: actor.roleIds, grants: standing.roleGrants };
  return carried.every((capability) => holdsCapability(held, capability)) ? null : 'role_grants';
}

// A role configured to be given by the bot or chosen by members passes that row too, whoever configures it.
function offered(standing: Standing, role: FactRole, purpose: RoleTarget['purpose']): Refusal | null {
  if (purpose === undefined) return null;
  // Against @everyone, which whoever gets the role has at least.
  const everyone = effectivePermissions(standing.roles, standing.guildId, []);
  if (purpose === 'verification') return ofOwnAccord(standing, role, 'verification', everyone);
  if (purpose === 'panel') {
    // As at the click, so that no role is offered that some member would be refused.
    return standing.roleRestricts ? 'role_restricts' : ofOwnAccord(standing, role, 'self', everyone);
  }
  return ofOwnAccord(standing, role, 'rule', 0n);
}

function onAdding(standing: Standing, role: FactRole, target: RoleTarget, giving: Giving): Refusal | null {
  if (giving === 'staff') return onOrder(standing, role) ?? offered(standing, role, target.purpose);
  // A panel role never restricts: one that came to restrict after it was offered is not taken on either.
  if (target.purpose === 'panel' && standing.roleRestricts) return 'role_restricts';
  const holder = effectivePermissions(standing.roles, standing.guildId, standing.actor?.roleIds ?? []);
  return ofOwnAccord(standing, role, giving, holder);
}

function onRole(standing: Standing, bot: Bot, target: RoleTarget, giving: Giving): Refusal | null {
  const role = standing.roles.get(target.roleId);
  // A role change needs a fresh mirror (decide.ts), so this one is gone for good.
  if (!role) return 'role_missing';
  if (role.managed || target.roleId === standing.guildId) return 'role_not_assignable';
  const removing = target.change === 'remove';
  // A rule never gives to the owner or the bot. The end of a temporary role takes it from anyone.
  if (giving === 'rule' && !removing && target.userId !== undefined) {
    const shielded = protectedTarget(standing, bot, target.userId);
    if (shielded) return shielded;
  }
  const refused = giving === 'staff' ? aboveStaff(standing, target, role.position) : null;
  if (refused) return refused;
  if (!isAbove(standing, bot.roleIds, role.position)) return 'role_above_bot';
  if (removing && giving === 'rule') return null;
  // Taking a role away from oneself is safe unless it was keeping one from something. Staff removal is as giving.
  if (removing && giving !== 'staff') return standing.roleRestricts ? 'role_restricts' : null;
  return onAdding(standing, role, target, giving);
}

// A member chooses a role for themselves only through a public request that names them.
function givingOf(request: AuthorizationRequest, target: RoleTarget): Giving | null {
  const { actor } = request;
  if (request.public) {
    if (actor.kind !== 'member' || target.userId !== actor.userId) return null;
    return target.purpose === 'verification' ? 'verification' : 'self';
  }
  return actor.kind === 'system' ? 'rule' : 'staff';
}

// A rule that changes roles names the role and the member, and only the two origins of the contract change any.
function ruleMayChange(request: AuthorizationRequest, target: RoleTarget): boolean {
  if (request.actor.kind !== 'system') return true;
  const only = ORIGIN_CHANGES.get(request.actor.origin);
  const change = target.change ?? 'add';
  return target.userId !== undefined && (only === undefined ? change === 'add' : only === change);
}

/** Hierarchy and role contents. With `roleId` the request changes a role; with only `userId` it acts on a member. */
export function checkTarget(request: AuthorizationRequest, standing: Standing): Refusal | null {
  const { target } = request;
  // The two role origins do nothing else.
  const roleTarget = target && 'roleId' in target ? target : undefined;
  if (request.actor.kind === 'system' && ORIGIN_CHANGES.has(request.actor.origin) && !roleTarget) return 'denied';
  if (!target) return null;
  const giving = roleTarget ? givingOf(request, roleTarget) : null;
  // Any other public request with a target is denied.
  if (request.public && giving !== 'self' && giving !== 'verification') return 'denied';
  const { bot } = standing;
  if (!bot) return 'permissions_unavailable';
  if (!roleTarget) return onMember(standing, bot, (target as { userId: string }).userId);
  if (giving === null || !ruleMayChange(request, roleTarget)) return 'denied';
  return onRole(standing, bot, roleTarget, giving);
}
