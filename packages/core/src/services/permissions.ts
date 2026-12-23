import { type ModuleManifest, type PermissionSet, permissionSetSchema } from '@empirecommunity/bot-contracts';
import { changePermissionSet, loadPermissionSet, type Pool } from '@empirecommunity/bot-db';

import type { Authorizer } from '../authorization/authorizer.js';
import { catalogOf, planPermissionChange } from './permission-changes.js';
import { auditOf, isRevision, type Outcome, refuse, requestFor, type Staff } from './staff.js';

/** The one place that writes grants and command rules, for Discord and the panel. */

const MANAGE = 'core.permissions.manage';

export interface PermissionService {
  read(request: {
    readonly guildId: string;
    readonly staff: Staff;
  }): Promise<Outcome<PermissionSet & { revision: number }>>;
  /** `set` is the whole of what the server should have, and `revision` the one it was read at. */
  replace(request: {
    readonly guildId: string;
    readonly revision: number;
    readonly set: unknown;
    readonly staff: Staff;
  }): Promise<Outcome<{ revision: number }>>;
}

export function createPermissionService(deps: {
  readonly pool: Pool;
  readonly authorizer: Pick<Authorizer, 'authorize' | 'recordDenied'>;
  readonly manifests: readonly ModuleManifest[];
}): PermissionService {
  const { pool, authorizer } = deps;
  const catalog = catalogOf(deps.manifests);

  const refusedAccess = async (guildId: string, staff: Staff) => {
    const decision = await authorizer.authorize(requestFor(guildId, staff, MANAGE));
    return decision.allowed ? null : ({ ok: false, reasonKey: decision.reasonKey } as const);
  };

  return {
    async read({ guildId, staff }) {
      return (await refusedAccess(guildId, staff)) ?? { ok: true, ...(await loadPermissionSet(pool, guildId)) };
    },

    async replace({ guildId, revision, set, staff }) {
      const wanted = permissionSetSchema.safeParse(set);
      if (!wanted.success || !isRevision(revision)) return refuse('invalid_input');
      const denied = await refusedAccess(guildId, staff);
      if (denied) return denied;
      const { actor, interaction } = staff;
      // As `requestFor` does: what an interaction delivered counts for a member only.
      const delivered = actor.kind === 'member' ? interaction?.actorRoleIds : undefined;
      const audit = auditOf(guildId, staff, MANAGE);
      const outcome = await changePermissionSet(pool, audit, revision, (snapshot) =>
        planPermissionChange({
          guildId,
          // What the interaction delivered is newer than the mirror.
          actor: { userId: actor.userId, roleIds: delivered ?? snapshot.actorRoleIds },
          snapshot,
          wanted: wanted.data,
          catalog,
        }),
      );
      if ('revision' in outcome) return { ok: true, revision: outcome.revision };
      if (outcome.refusal === 'stale') return refuse('stale_revision');
      // An attempt to give or take what the actor may not.
      const { refused } = outcome;
      authorizer.recordDenied({
        guildId,
        actorKind: actor.kind,
        actorId: actor.userId,
        capability: MANAGE,
        target: refused ? { kind: refused.targetKind, id: refused.targetId } : null,
        ...(refused?.detail && { detail: refused.detail }),
        reason: outcome.refusal,
      });
      return refuse(outcome.refusal);
    },
  };
}
