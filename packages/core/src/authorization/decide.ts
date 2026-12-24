import type { AuthorizationFacts, AuthorizationRequest } from '@empirecommunity/bot-contracts';

import { channelChain, channelRulesRefuse, roleRulesRefuse } from './command-rules.js';
import { DANGEROUS_PERMISSIONS } from './permissions.js';
import type { Refusal } from './refusals.js';
import { effectivePermissions } from './roles.js';
import { checkTarget, type Standing } from './target.js';

export const TWO_FACTOR_VALID_MS = 30 * 24 * 60 * 60 * 1000;
/** How far ahead of this clock a verification may be dated: the database dates it, with a clock of its own. */
export const TWO_FACTOR_CLOCK_SKEW_MS = 5 * 60 * 1000;

/** What the manifests and the core say about the capability asked for. */
export interface CapabilityRule {
  readonly sensitive: boolean;
  /** Discord's Administrator and Manage Server give it. */
  readonly setup: boolean;
}

export interface Circumstances {
  /** Undefined for a public request, and for a capability no manifest declares. */
  readonly capability: CapabilityRule | undefined;
  readonly botUserId: string | undefined;
  /** For a system actor: whether a manifest declares its origin with this capability. */
  readonly originDeclared: boolean;
  readonly requireTwoFactor: boolean;
  readonly now: Date;
  /** The capabilities the target role counts as granted through `powerRoles`; null when a setting cannot be read. */
  readonly rolePower: readonly string[] | null;
}

type Interaction = Extract<AuthorizationRequest, { actor: { kind: 'member' } }>['interaction'];

const interactionOf = (request: AuthorizationRequest): Interaction =>
  request.actor.kind === 'member' ? request.interaction : undefined;

// The types forbid the rest, but a request that got past them is still denied.
function isWellFormed(request: AuthorizationRequest, capability: CapabilityRule | undefined): boolean {
  const isPublic = (request.public as unknown) === true;
  if (isPublic === (request.capability !== undefined)) return false;
  if (isPublic) return request.actor.kind === 'member' && typeof request.command === 'string';
  return capability !== undefined;
}

// What a mirror that is not fresh still allows: an interaction, without sensitive capabilities or role changes.
function mirrorAllows(request: AuthorizationRequest, facts: AuthorizationFacts, sensitive: boolean): boolean {
  if (!facts.guild || facts.guild.left || !facts.mirror.synced) return false;
  if (facts.mirror.fresh) return true;
  const changesRole = request.target !== undefined && 'roleId' in request.target;
  return interactionOf(request) !== undefined && !sensitive && !changesRole;
}

/** The actor's roles without @everyone: the interaction's, which is newer, or else the mirror's. */
export function actorRoleIds(request: AuthorizationRequest, facts: AuthorizationFacts): readonly string[] {
  const { actor } = request;
  if (actor.kind === 'system') return [];
  const mirrored = facts.members.find((member) => member.userId === actor.userId)?.roleIds;
  return interactionOf(request)?.actorRoleIds ?? mirrored ?? [];
}

function standingOf(
  request: AuthorizationRequest,
  facts: AuthorizationFacts & { readonly guild: NonNullable<AuthorizationFacts['guild']> },
  botUserId: string | undefined,
  rolePower: Circumstances['rolePower'],
): Standing {
  const mirrored = (userId: string) => facts.members.find((member) => member.userId === userId)?.roleIds;
  const interaction = interactionOf(request);
  const { actor } = request;
  const botRoles = botUserId === undefined ? undefined : mirrored(botUserId);
  return {
    guildId: request.guildId,
    ownerId: facts.guild.ownerId,
    roles: new Map(facts.roles.map((role) => [role.roleId, role])),
    fresh: facts.mirror.fresh,
    bot: botUserId !== undefined && botRoles ? { userId: botUserId, roleIds: botRoles } : null,
    actor: actor.kind === 'system' ? null : { userId: actor.userId, roleIds: actorRoleIds(request, facts) },
    delivered:
      interaction?.targetUserId === undefined
        ? null
        : { userId: interaction.targetUserId, roleIds: interaction.targetRoleIds },
    mirrored,
    roleOverwriteAllows: facts.roleOverwriteAllows,
    roleGrants: facts.roleGrants,
    roleRestricts: facts.roleRestricts,
    rolePower,
  };
}

// Resolution steps 2 to 6, for a person. The first that matches wins.
function resolve(
  request: AuthorizationRequest,
  facts: AuthorizationFacts,
  standing: Standing & { readonly actor: NonNullable<Standing['actor']> },
  capability: CapabilityRule | undefined,
): Refusal | null {
  const { actor, guildId, ownerId, roles } = standing;
  if (actor.userId === ownerId) return null;
  const { Administrator, ManageGuild } = DANGEROUS_PERMISSIONS;
  const permissions = effectivePermissions(roles, guildId, actor.roleIds);
  if (capability?.setup && (permissions & (Administrator | ManageGuild)) !== 0n) return null;
  const chain = channelChain(request.channelId, interactionOf(request)?.threadParentId, facts.channel);
  if (channelRulesRefuse(facts.rules, chain)) return 'channel_not_allowed';
  const held = [guildId, ...actor.roleIds];
  const grants = facts.grants.filter(({ roleId }) => held.includes(roleId));
  if (roleRulesRefuse(facts.rules, held) || grants.some(({ effect }) => effect === 'deny')) return 'denied';
  return grants.length > 0 || request.public ? null : 'denied';
}

function recentlyVerified(verifiedAt: Date | null, now: Date): boolean {
  if (verifiedAt === null) return false;
  const age = now.getTime() - verifiedAt.getTime();
  return age >= -TWO_FACTOR_CLOCK_SKEW_MS && age <= TWO_FACTOR_VALID_MS;
}

/** The permission check on facts already read (docs/contracts/permissions.md). Null means allowed. */
export function decide(
  request: AuthorizationRequest,
  facts: AuthorizationFacts,
  { capability, botUserId, originDeclared, requireTwoFactor, now, rolePower }: Circumstances,
): Refusal | null {
  if (!isWellFormed(request, capability)) return 'denied';
  if (request.actor.kind === 'system' && !originDeclared) return 'denied';
  const sensitive = capability?.sensitive === true;
  const { guild } = facts;
  if (!guild || !mirrorAllows(request, facts, sensitive)) return 'permissions_unavailable';
  const standing = standingOf(request, { ...facts, guild }, botUserId, rolePower);
  const { actor } = standing;
  if (actor) {
    // An interaction proves membership; for the others the mirror must list the person.
    if (!interactionOf(request) && !standing.mirrored(actor.userId)) return 'denied';
    const refused = resolve(request, facts, { ...standing, actor }, capability);
    if (refused) return refused;
  }
  const refused = checkTarget(request, standing);
  if (refused) return refused;
  if (!sensitive || !actor) return null;
  // The owner is never suspended: their row is there for the alert.
  if (facts.suspended && actor.userId !== guild.ownerId) return 'actor_suspended';
  if (!requireTwoFactor) return null;
  return recentlyVerified(facts.verifiedAt, now) ? null : 'two_factor_required';
}
