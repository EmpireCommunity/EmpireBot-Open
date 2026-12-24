import {
  type ModuleManifest,
  type PermissionSet,
  permissionSetSchema,
  type PermissionSnapshot,
} from '@empirecommunity/bot-contracts';
import { changePermissionSet, loadGuildSubjects, loadPermissionSet, type Pool } from '@empirecommunity/bot-db';

import type { Authorizer } from '../authorization/authorizer.js';
import { acceptsNoCommandRule } from '../authorization/exemptions.js';
import { catalogOf, namesRealEntry, planPermissionChange } from './permission-changes.js';
import {
  applyEdit,
  clearedBy,
  entriesOf,
  type PermissionEdit,
  type PermissionSubject,
  type SubjectEntry,
} from './permission-selection.js';
import { selfGivenRoles } from './settings.js';
import { auditOf, isRevision, type Outcome, refuse, requestFor, type Staff } from './staff.js';

/** The one place that writes grants and command rules, for Discord and the panel. */

const MANAGE = 'core.permissions.manage';

export interface PermissionService {
  read(request: {
    readonly guildId: string;
    readonly staff: Staff;
  }): Promise<Outcome<PermissionSet & { revision: number }>>;
  /**
   * `set` is the whole of what the server should have, and `revision` the one it was read at. `confirmed` accepts that
   * members already hold a role that gets a capability.
   */
  replace(request: {
    readonly guildId: string;
    readonly revision: number;
    readonly set: unknown;
    readonly staff: Staff;
    readonly confirmed?: boolean;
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
    readonly confirmed?: boolean;
  }): Promise<Outcome<{ revision: number; cleared: readonly string[] }>>;
}

export function createPermissionService(deps: {
  readonly pool: Pool;
  readonly authorizer: Pick<Authorizer, 'authorize' | 'recordDenied'>;
  readonly manifests: readonly ModuleManifest[];
}): PermissionService {
  const { pool, authorizer } = deps;
  const catalog = catalogOf(deps.manifests);
  const offering = deps.manifests.filter(({ settings }) => Object.keys(settings?.selfRoles ?? {}).length > 0);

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

    async edit({ guildId, revision, staff, subject, edit, confirmed = false }) {
      const current = await read({ guildId, staff });
      if (!current.ok) return current;
      if (current.revision !== revision) return refuse('stale_revision');
      const existing = await loadGuildSubjects(pool, guildId);
      const set = applyEdit(current, subject, edit, existing);
      if (!set) return refuse('invalid_input');
      const written = await service.replace({ guildId, revision, set, staff, confirmed });
      return written.ok ? { ...written, cleared: clearedBy(current, subject, edit, existing) } : written;
    },

    async replace({ guildId, revision, set, staff, confirmed = false }) {
      const wanted = permissionSetSchema.safeParse(set);
      if (!wanted.success || !isRevision(revision)) return refuse('invalid_input');
      const denied = await refusedAccess(guildId, staff);
      if (denied) return denied;
      const { actor, interaction } = staff;
      // As `requestFor` does: what an interaction delivered counts for a member only.
      const delivered = actor.kind === 'member' ? interaction?.actorRoleIds : undefined;
      const audit = auditOf(guildId, staff, MANAGE);
      const reads = {
        settingsOf: offering.map(({ id }) => id),
        holdersOf: wanted.data.grants.filter(({ effect }) => effect === 'allow').map(({ roleId }) => roleId),
      };
      const plan = (snapshot: PermissionSnapshot) =>
        planPermissionChange({
          guildId,
          // What the interaction delivered is newer than the mirror.
          actor: { userId: actor.userId, roleIds: delivered ?? snapshot.actorRoleIds },
          snapshot,
          wanted: wanted.data,
          catalog,
          selfGiven: selfGivenRoles(offering, snapshot.settings),
          confirmed,
        });
      const outcome = await changePermissionSet(pool, audit, revision, plan, reads);
      if ('revision' in outcome) return { ok: true, revision: outcome.revision };
      if (outcome.refusal === 'stale') return refuse('stale_revision');
      // A question, not an attempt at something refused.
      if (outcome.refusal === 'confirm_role_held') return { ...refuse(outcome.refusal), held: outcome.held ?? [] };
      // An attempt to give or take what the actor may not.
      const { refused } = outcome;
      // An id nobody found may be anything, a member's included: it stays out of the record.
      const named = namesRealEntry(outcome.refusal) ? refused : undefined;
      authorizer.recordDenied({
        guildId,
        actorKind: actor.kind,
        actorId: actor.userId,
        capability: MANAGE,
        target: named ? { kind: named.targetKind, id: named.targetId } : null,
        ...(refused?.detail && { detail: refused.detail }),
        reason: outcome.refusal,
      });
      const setting = refused?.detail?.['setting'];
      return { ...refuse(outcome.refusal), ...(typeof setting === 'string' && { params: { setting } }) };
    },
  };
  return service;
}
