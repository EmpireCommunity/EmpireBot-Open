import type { AuthorizationRequest } from '@empirecommunity/bot-contracts';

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
}

type Bot = NonNullable<Standing['bot']>;
type RoleTarget = { readonly roleId: string; readonly userId?: string };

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

function onRole(standing: Standing, bot: Bot, target: RoleTarget, giving: Giving): Refusal | null {
  const role = standing.roles.get(target.roleId);
  if (!role) return 'permissions_unavailable';
  if (role.managed || target.roleId === standing.guildId) return 'role_not_assignable';
  if (giving === 'rule' && target.userId !== undefined) {
    const shielded = protectedTarget(standing, bot, target.userId);
    if (shielded) return shielded;
  }
  const refused = giving === 'staff' ? aboveStaff(standing, target, role.position) : null;
  if (refused) return refused;
  if (!isAbove(standing, bot.roleIds, role.position)) return 'role_above_bot';
  // The owner may give by order whatever the role carries.
  if (giving === 'staff' && standing.actor?.userId === standing.ownerId) return null;
  const holder = effectivePermissions(standing.roles, standing.guildId, standing.actor?.roleIds ?? []);
  const overwriteAllows = standing.roleOverwriteAllows.reduce((bits, allow) => bits | BigInt(allow), 0n);
  const contents = { permissions: BigInt(role.permissions), overwriteAllows };
  return mayCarry(giving, contents, holder) ? null : 'role_permissions';
}

// A member chooses a role for themselves only through a public request that names them.
function givingOf(request: AuthorizationRequest, target: RoleTarget): Giving | null {
  const { actor } = request;
  if (request.public) return actor.kind === 'member' && target.userId === actor.userId ? 'self' : null;
  return actor.kind === 'system' ? 'rule' : 'staff';
}

/**
 * Hierarchy and role contents. With `roleId` the request changes a role; with only `userId` it acts on a member.
 * Until the roles contract says otherwise, removing a role is checked like giving it.
 */
export function checkTarget(request: AuthorizationRequest, standing: Standing): Refusal | null {
  const { target } = request;
  if (!target) return null;
  const giving = 'roleId' in target ? givingOf(request, target) : null;
  // Any other public request with a target is denied.
  if (request.public && giving !== 'self') return 'denied';
  const { bot } = standing;
  if (!bot) return 'permissions_unavailable';
  if (!('roleId' in target)) return onMember(standing, bot, target.userId);
  return giving === null ? 'denied' : onRole(standing, bot, target, giving);
}
