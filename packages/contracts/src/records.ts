/**
 * What the core services read and write of one server. Types only: the queries are in bot-db and the rules in
 * bot-core. Ids and permission bits are strings.
 */
import type { FactRole } from './facts.js';
import type { CommandRuleEntry, GrantEntry, PermissionSet } from './permission-set.js';

export type Gender = 'female' | 'male';

/** What a staff member did to one thing, for its audit row. `detail` never holds the id of a person. */
export interface AuditEntry {
  readonly targetKind: 'member' | 'role' | 'channel' | 'module';
  readonly targetId: string;
  readonly reason?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>;
}

/** Who did it, and the capability they used. */
export interface StaffAudit {
  readonly guildId: string;
  readonly actorKind: 'member' | 'panel';
  readonly actorId: string;
  readonly action: string;
}

export interface LocaleFacts {
  /** The member's own choices; null when they made none. */
  readonly locale: string | null;
  readonly gender: string | null;
  /** The core's settings of the server, as stored. */
  readonly serverSettings: unknown;
}

export interface MemberPreferences {
  /** Absent keeps what is stored; null removes it. */
  readonly locale?: string | null;
  readonly gender?: Gender | null;
}

export interface StoredSetting {
  readonly schemaVersion: number;
  readonly data: unknown;
  readonly revision: number;
}

export interface CooldownFacts {
  readonly overrides: readonly {
    readonly subjectType: 'role' | 'channel';
    readonly subjectId: string;
    readonly seconds: number;
  }[];
  /** The category of the channel; null when it has none or the mirror does not hold it. */
  readonly categoryId: string | null;
}

/** What a change of grants and command rules is judged against, read under the lock of the revision. */
export interface PermissionSnapshot {
  readonly ownerId: string;
  readonly roles: readonly FactRole[];
  readonly channelIds: readonly string[];
  /** The actor's roles as the mirror has them. */
  readonly actorRoleIds: readonly string[];
  readonly stored: PermissionSet;
  /** The stored settings of the modules whose roles members get by themselves. */
  readonly settings: readonly (StoredSetting & { readonly moduleId: string })[];
  /** How many members hold each role that was asked about; a role nobody holds is left out. */
  readonly holders: readonly RoleHolders[];
}

export interface RoleHolders {
  readonly roleId: string;
  readonly count: number;
}

export interface PermissionChanges {
  readonly removedGrants: readonly GrantEntry[];
  /** New or changed. */
  readonly savedGrants: readonly GrantEntry[];
  readonly removedRules: readonly CommandRuleEntry[];
  readonly savedRules: readonly CommandRuleEntry[];
}
