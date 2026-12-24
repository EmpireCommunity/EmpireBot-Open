import type {
  AuthorizationQuery,
  AuthorizationRequest,
  Authorize,
  DeniedAttempt,
  ModuleManifest,
} from '@empirecommunity/bot-contracts';
import { insertDeniedAttempt, loadAuthorizationFacts, type Pool } from '@empirecommunity/bot-db';

import { errorSummary, type Logger } from '../logger.js';
import { type CapabilityRule, decide } from './decide.js';
import { createDenialLog } from './denial-log.js';
import { acceptsNoCommandRule } from './exemptions.js';
import type { Refusal } from './refusals.js';
import { isSetupCapability } from './setup.js';

export interface AuthorizerOptions {
  readonly pool: Pick<Pool, 'query'>;
  /** The core's and those of every installed module: a capability none of them declares is refused. */
  readonly manifests: readonly ModuleManifest[];
  /** Off only in development (docs/contracts/runtime.md). */
  readonly requireTwoFactor: boolean;
  /** The bot's own user id, undefined until it is known; hierarchy checks refuse without it. */
  readonly botUserId: () => string | undefined;
  readonly logger: Logger;
  readonly now?: () => Date;
}

export interface Authorizer {
  readonly authorize: Authorize;
  /** Records a refusal a service made after authorize allowed the request; repeats are counted, not written. */
  recordDenied(attempt: DeniedAttempt): void;
  /** Writes the pending counts of refused attempts. */
  close(): Promise<void>;
}

function queryOf(request: AuthorizationRequest, botUserId: string | undefined): AuthorizationQuery {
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
  const denials = createDenialLog({ write: (attempt) => insertDeniedAttempt(pool, attempt), now, logger });

  const check = async (request: AuthorizationRequest, capability: CapabilityRule | undefined) => {
    try {
      const bot = botUserId();
      const facts = await loadAuthorizationFacts(pool, queryOf(request, bot));
      const { actor } = request;
      const originDeclared = actor.kind === 'system' && origins.has(`${actor.origin} ${request.capability}`);
      return decide(request, facts, { capability, botUserId: bot, originDeclared, requireTwoFactor, now: now() });
    } catch (error) {
      logger.error('permissions.check_failed', { guildId: request.guildId, ...errorSummary(error) });
      return 'permissions_unavailable';
    }
  };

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
    recordDenied: (attempt) => denials.record(attempt),
    close: () => denials.close(),
  };
}
