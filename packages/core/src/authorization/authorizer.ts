import type {
  AuthorizationQuery,
  AuthorizationRequest,
  Authorize,
  AuthorizationFacts,
  DeniedAttempt,
  ModuleManifest,
  RolePort,
} from '@empirecommunity/bot-contracts';
import { insertDeniedAttempt, loadAuthorizationFacts, loadStaffMember, type Pool } from '@empirecommunity/bot-db';

import { errorSummary, type Logger } from '../logger.js';
import { powerListing } from '../services/settings.js';
import { opensMoreThan } from './channel-access.js';
import { actorRoleIds, type CapabilityRule, decide } from './decide.js';
import { createDenialLog } from './denial-log.js';
import { acceptsNoCommandRule } from './exemptions.js';
import type { Refusal } from './refusals.js';
import { effectivePermissions } from './roles.js';
import { isSetupCapability } from './setup.js';
import { isStaffMember } from './staff.js';

/** How long the channels of a server may take to be read from Discord. */
const CHANNEL_READ_MS = 10_000;

export interface AuthorizerOptions {
  readonly pool: Pick<Pool, 'query'>;
  /** The core's and those of every installed module: a capability none of them declares is refused. */
  readonly manifests: readonly ModuleManifest[];
  /** Off only in development (docs/contracts/runtime.md). */
  readonly requireTwoFactor: boolean;
  /** The bot's own user id, undefined until it is known; hierarchy checks refuse without it. */
  readonly botUserId: () => string | undefined;
  /** Read for a staff member's role change; without it such a change is refused. */
  readonly channels?: RolePort['channels'];
  readonly logger: Logger;
  readonly now?: () => Date;
}

export interface Authorizer {
  readonly authorize: Authorize;
  /**
   * Whether the member is staff of the server, for what never acts on staff; so is anyone in a server unknown here, and
   * anyone while its mirror is not fresh, as who is staff cannot be told then.
   * `held` are roles an event says they have: they count beside those of the mirror.
   */
  isStaff(guildId: string, userId: string, held?: readonly string[]): Promise<boolean>;
  /** Records a refusal a service made after authorize allowed the request; repeats are counted, not written. */
  recordDenied(attempt: DeniedAttempt): void;
  /** Writes the pending counts of refused attempts. */
  close(): Promise<void>;
}

type PowerModules = readonly (ModuleManifest & { readonly settings: NonNullable<ModuleManifest['settings']> })[];

const powerModulesOf = (manifests: readonly ModuleManifest[]): PowerModules =>
  manifests.filter((manifest): manifest is PowerModules[number] => (manifest.settings?.powerRoles?.length ?? 0) > 0);

// A staff member gives or takes no role that opens a channel they have less of, read from Discord at that moment.
async function channelAccess(
  channels: ((guildId: string) => ReturnType<RolePort['channels']>) | undefined,
  request: AuthorizationRequest,
  facts: AuthorizationFacts,
): Promise<Refusal | null> {
  const { actor, guildId, target, capability } = request;
  if (actor.kind === 'system' || capability === undefined || !target || !('roleId' in target)) return null;
  if (actor.userId === facts.guild?.ownerId) return null;
  if (!channels) return 'permissions_unavailable';
  const roleIds = actorRoleIds(request, facts);
  const roles = new Map(facts.roles.map((role) => [role.roleId, role]));
  const permissions = effectivePermissions(roles, guildId, roleIds);
  const holder = { guildId, userId: actor.userId, roleIds, permissions };
  const read = await channels(guildId);
  return opensMoreThan(holder, target.roleId, read) ? 'role_channel_access' : null;
}

function queryOf(
  request: AuthorizationRequest,
  botUserId: string | undefined,
  powered: PowerModules,
): AuthorizationQuery {
  const { actor, guildId, target, command, channelId } = request;
  const actorId = actor.kind === 'system' ? null : actor.userId;
  const parent = actor.kind === 'member' ? request.interaction?.threadParentId : undefined;
  const userIds = [actorId, target?.userId, botUserId].filter((id) => typeof id === 'string');
  return {
    guildId,
    actorId,
    userIds: [...new Set(userIds)],
    capability: request.capability ?? null,
    command: command === undefined || acceptsNoCommandRule(command) ? null : command,
    // Of a thread, the category is its parent's.
    channelId: parent === undefined ? (channelId ?? null) : parent,
    roleId: target && 'roleId' in target ? target.roleId : null,
    powerModules: powered.map(({ id }) => id),
    powerCapabilities: powered.map(({ settings }) => settings.capability),
  };
}

function attemptOf(request: AuthorizationRequest, capability: string, reason: Refusal): DeniedAttempt {
  const { actor, guildId, target } = request;
  const roleId = target && 'roleId' in target ? target.roleId : undefined;
  const userId = target?.userId;
  return {
    guildId,
    actorKind: actor.kind,
    actorId: actor.kind === 'system' ? actor.origin : actor.userId,
    capability,
    target: userId ? { kind: 'member', id: userId } : roleId ? { kind: 'role', id: roleId } : null,
    ...(userId && roleId && { roleId }),
    reason,
  };
}

/** The one authorization function, reading the database for every request. It fails closed. */
export function createAuthorizer(options: AuthorizerOptions): Authorizer {
  const { pool, requireTwoFactor, botUserId, logger, now = () => new Date() } = options;
  const capabilities = new Map<string, CapabilityRule>(
    options.manifests
      .flatMap((manifest) => manifest.capabilities ?? [])
      .map(({ key, sensitive }) => [key, { sensitive, setup: isSetupCapability(key) }]),
  );
  const origins = new Set(
    options.manifests.flatMap(({ systemOrigins = {} }) =>
      Object.entries(systemOrigins).flatMap(([origin, allowed]) => allowed.map((key) => `${origin} ${key}`)),
    ),
  );
  const sensitive = [...capabilities].filter(([, rule]) => rule.sensitive).map(([key]) => key);
  const powered = powerModulesOf(options.manifests);
  // By object and server, gone with the object: nothing read for one save is used for another.
  const batches = new WeakMap<object, Map<string, ReturnType<RolePort['channels']>>>();
  const { channels } = options;
  const channelsFor = ({ batch }: AuthorizationRequest) =>
    channels &&
    ((guildId: string) => {
      const reads = (batch && batches.get(batch)) ?? new Map<string, ReturnType<RolePort['channels']>>();
      if (batch) batches.set(batch, reads);
      const read = reads.get(guildId) ?? channels(guildId, AbortSignal.timeout(CHANNEL_READ_MS));
      reads.set(guildId, read);
      return read;
    });
  const denials = createDenialLog({ write: (attempt) => insertDeniedAttempt(pool, attempt), now, logger });

  const check = async (request: AuthorizationRequest, capability: CapabilityRule | undefined) => {
    try {
      const bot = botUserId();
      const facts = await loadAuthorizationFacts(pool, queryOf(request, bot, powered));
      const { actor, target } = request;
      const originDeclared = actor.kind === 'system' && origins.has(`${actor.origin} ${request.capability}`);
      // Of the modules whose settings list the role, on or off.
      const listing =
        target && 'roleId' in target ? powerListing(powered, facts.powerSettings, [target.roleId]) : [];
      const rolePower = listing?.map((settings) => settings.capability) ?? null;
      const circumstances = { capability, botUserId: bot, originDeclared, requireTwoFactor, now: now(), rolePower };
      // Discord is asked only about a change that everything else allows.
      return decide(request, facts, circumstances) ?? (await channelAccess(channelsFor(request), request, facts));
    } catch (error) {
      logger.error('permissions.check_failed', { guildId: request.guildId, ...errorSummary(error) });
      return 'permissions_unavailable';
    }
  };

  /** Servers whose stale mirror has everyone taken for staff, and how often since it was said. */
  const unreadable = new Map<string, number>();

  return {
    async authorize(request) {
      const capability = request.capability === undefined ? undefined : capabilities.get(request.capability);
      const refused = await check(request, capability);
      if (refused === null) return { allowed: true };
      if (request.capability !== undefined && capability?.sensitive) {
        denials.record(attemptOf(request, request.capability, refused));
      }
      return { allowed: false, reasonKey: `errors.${refused}` };
    },
    async isStaff(guildId, userId, held = []) {
      const facts = await loadStaffMember(pool, guildId, userId, sensitive);
      if (facts === null) return true;
      if (facts.mirrorStale === true) {
        const spared = unreadable.get(guildId) ?? 0;
        if (spared === 0) logger.warn('permissions.mirror_stale', { guildId });
        unreadable.set(guildId, spared + 1);
        return true;
      }
      const spared = unreadable.get(guildId);
      if (spared !== undefined) {
        logger.info('permissions.mirror_fresh', { guildId, spared });
        unreadable.delete(guildId);
      }
      return isStaffMember(guildId, userId, { ...facts, roleIds: [...facts.roleIds, ...held] });
    },
    recordDenied: (attempt) => denials.record(attempt),
    close: () => denials.close(),
  };
}
