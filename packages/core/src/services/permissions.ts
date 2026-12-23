import { type ModuleManifest, type PermissionSet, permissionSetSchema } from '@empirecommunity/bot-contracts';
import { changePermissionSet, loadGuildSubjects, loadPermissionSet, type Pool } from '@empirecommunity/bot-db';

import type { Authorizer } from '../authorization/authorizer.js';
import { acceptsNoCommandRule } from '../authorization/exemptions.js';
import { catalogOf, planPermissionChange } from './permission-changes.js';
import {
  applyEdit,
  clearedBy,
  entriesOf,
  type PermissionEdit,
  type PermissionSubject,
  type SubjectEntry,
} from './permission-selection.js';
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
  /** What can be granted or ruled. */
  catalog(): { readonly capabilities: readonly string[]; readonly commands: readonly string[] };
  /** The entries of one capability or command; `gone` counts those of deleted roles and channels. */
  view(request: {
    readonly guildId: string;
    readonly staff: Staff;
    readonly subject: PermissionSubject;
  }): Promise<Outcome<{ revision: number; entries: readonly SubjectEntry[]; gone: number }>>;
  /**
   * One choice of a menu, over the revision the menu showed: written by `replace`, with its checks. `cleared` are the
   * roles or channels the menu had and no longer has.
   */
  edit(request: {
    readonly guildId: string;
    readonly revision: number;
    readonly staff: Staff;
    readonly subject: PermissionSubject;
    readonly edit: PermissionEdit;
  }): Promise<Outcome<{ revision: number; cleared: readonly string[] }>>;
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

  const read: PermissionService['read'] = async ({ guildId, staff }) =>
    (await refusedAccess(guildId, staff)) ?? { ok: true, ...(await loadPermissionSet(pool, guildId)) };

  const service: PermissionService = {
    read,

    catalog: () => ({
      capabilities: [...catalog.capabilities],
      commands: [...catalog.commands.keys()].filter((key) => !acceptsNoCommandRule(key)),
    }),

    async view({ guildId, staff, subject }) {
      const current = await read({ guildId, staff });
      if (!current.ok) return current;
      const existing = await loadGuildSubjects(pool, guildId);
      return { ok: true, revision: current.revision, ...entriesOf(current, subject, existing) };
    },

    async edit({ guildId, revision, staff, subject, edit }) {
      const current = await read({ guildId, staff });
      if (!current.ok) return current;
      if (current.revision !== revision) return refuse('stale_revision');
      const existing = await loadGuildSubjects(pool, guildId);
      const set = applyEdit(current, subject, edit, existing);
      if (!set) return refuse('invalid_input');
      const written = await service.replace({ guildId, revision, set, staff });
      return written.ok ? { ...written, cleared: clearedBy(current, subject, edit, existing) } : written;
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
      // Only these two refusals come after the role or channel was found: otherwise its id is whatever was sent, a
      // member's included, and stays out of the record.
      const named = outcome.refusal === 'denied' || outcome.refusal === 'role_above_you' ? refused : undefined;
      authorizer.recordDenied({
        guildId,
        actorKind: actor.kind,
        actorId: actor.userId,
        capability: MANAGE,
        target: named ? { kind: named.targetKind, id: named.targetId } : null,
        ...(refused?.detail && { detail: refused.detail }),
        reason: outcome.refusal,
      });
      return refuse(outcome.refusal);
    },
  };
  return service;
}
