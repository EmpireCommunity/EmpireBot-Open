import { liftSuspension, loadServerOwner, type Pool } from '@empirecommunity/bot-db';

import type { Authorizer } from '../authorization/authorizer.js';
import { auditOf, type Outcome, refuse, requestFor, type Staff } from './staff.js';

/** Lifting a staff suspension, which only the server owner may do (docs/contracts/moderation.md). */

const MANAGE = 'core.permissions.manage';

export interface SuspensionService {
  lift(request: { readonly guildId: string; readonly userId: string; readonly staff: Staff }): Promise<Outcome>;
}

export function createSuspensionService(deps: {
  readonly pool: Pool;
  readonly authorizer: Pick<Authorizer, 'authorize' | 'recordDenied'>;
}): SuspensionService {
  const { pool, authorizer } = deps;
  return {
    async lift({ guildId, userId, staff }) {
      const decision = await authorizer.authorize(requestFor(guildId, staff, MANAGE));
      if (!decision.allowed) return { ok: false, reasonKey: decision.reasonKey };
      const ownerId = await loadServerOwner(pool, guildId);
      const { actor } = staff;
      // Proposed by the contract: a grant of the capability is not enough.
      if (actor.userId !== ownerId) {
        authorizer.recordDenied({
          guildId,
          actorKind: actor.kind,
          actorId: actor.userId,
          capability: MANAGE,
          target: { kind: 'member', id: userId },
          reason: 'owner_only',
        });
        return refuse('owner_only');
      }
      // The owner is never suspended: their row is there for the alert only, and lifting it would restart their count.
      if (userId === ownerId) return refuse('not_suspended');
      const lifted = await liftSuspension(pool, auditOf(guildId, staff, MANAGE), userId);
      return lifted ? { ok: true } : refuse('not_suspended');
    },
  };
}
