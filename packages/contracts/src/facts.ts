/**
 * What the permission check reads of one server, in one snapshot, and what it writes when it denies. Types only: the
 * queries are in bot-db and the decision in bot-core. Ids and permission bits are strings.
 */

import type { GrantEntry } from './permission-set.js';
import type { AuditEntry, StoredSetting } from './records.js';

export interface AuthorizationQuery {
  readonly guildId: string;
  /** Whose two-factor record is read; null when work the bot starts itself asks. */
  readonly actorId: string | null;
  /** The actor, the target and the bot, those that apply. */
  readonly userIds: readonly string[];
  readonly capability: string | null;
  readonly command: string | null;
  /** The channel whose category counts: for a thread, its parent. */
  readonly channelId: string | null;
  /** The role being changed, to read what it carries. */
  readonly roleId: string | null;
  /** The modules with `powerRoles` settings, and the capabilities that govern those settings. */
  readonly powerModules: readonly string[];
  readonly powerCapabilities: readonly string[];
}

export interface FactRole {
  readonly roleId: string;
  readonly position: number;
  readonly permissions: string;
  readonly managed: boolean;
}

export interface FactRule {
  readonly subjectType: 'role' | 'channel';
  readonly subjectId: string;
  /** Null in a row that only overrides the cooldown. */
  readonly effect: 'allow' | 'deny' | null;
}

export interface AuthorizationFacts {
  readonly guild: { readonly ownerId: string; readonly left: boolean } | null;
  readonly mirror: { readonly synced: boolean; readonly fresh: boolean };
  readonly roles: readonly FactRole[];
  /** Those of `userIds` the mirror lists as members now. */
  readonly members: readonly { readonly userId: string; readonly roleIds: readonly string[] }[];
  /** Of the capability. */
  readonly grants: readonly { readonly roleId: string; readonly effect: 'allow' | 'deny' }[];
  /** Of the command. */
  readonly rules: readonly FactRule[];
  /** Of `channelId`; null when the mirror does not hold it. */
  readonly channel: { readonly parentId: string | null } | null;
  /** Allow bits of the role in the overwrites of the channels the bot can see. */
  readonly roleOverwriteAllows: readonly string[];
  /**
   * With `roleId`: every grant, of the server, of a capability that is granted to the role or governs a `powerRoles`
   * setting.
   */
  readonly roleGrants: readonly GrantEntry[];
  /** With `roleId`: the role has a `deny` grant, a `deny` command rule or an overwrite that denies. */
  readonly roleRestricts: boolean;
  /** With `roleId`: the stored settings of `powerModules`. */
  readonly powerSettings: readonly (StoredSetting & { readonly moduleId: string })[];
  readonly verifiedAt: Date | null;
  /** A suspension of the actor in this server stands (docs/contracts/moderation.md). */
  readonly suspended: boolean;
}

/** A refused use of a sensitive capability. `repeats` is set on the row that counts those that followed the first. */
export interface DeniedAttempt {
  readonly guildId: string;
  readonly actorKind: 'member' | 'panel' | 'system';
  readonly actorId: string;
  readonly capability: string;
  readonly target: { readonly kind: AuditEntry['targetKind']; readonly id: string } | null;
  /** The role of a change on a member, who is then the target. */
  readonly roleId?: string;
  /** What the refused change was, as in the row of an applied one. */
  readonly detail?: AuditEntry['detail'];
  readonly reason: string;
  readonly repeats?: number;
}
