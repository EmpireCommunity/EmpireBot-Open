import type {
  AuditEntry,
  CommandRuleEntry,
  GrantEntry,
  ModuleManifest,
  PermissionSet,
  PermissionSnapshot,
} from '@empirecommunity/bot-contracts';
import type { PermissionPlan } from '@empirecommunity/bot-db';

import { acceptsNoCommandRule } from '../authorization/exemptions.js';
import { DANGEROUS_PERMISSIONS } from '../authorization/permissions.js';
import { effectivePermissions, highestPosition, type Roles } from '../authorization/roles.js';
import { isSetupCapability } from '../authorization/setup.js';

/**
 * Who may add, change or remove each grant and command rule (docs/contracts/permissions.md, "Changing grants and
 * command rules"). Pure: the snapshot was read under the lock of the revision. It never asks authorize about a role:
 * the check on giving a role would refuse @everyone, and the rules of a role are not the giving of it.
 */

export type ChangeRefusal = 'denied' | 'role_above_you' | 'unknown_entry' | 'rule_not_allowed';

export interface PermissionCatalog {
  readonly capabilities: ReadonlySet<string>;
  /** Command key to the capability it declares; null for a public command. */
  readonly commands: ReadonlyMap<string, string | null>;
}

export function catalogOf(manifests: readonly ModuleManifest[]): PermissionCatalog {
  const commands = manifests.flatMap((manifest) => manifest.commands ?? []);
  return {
    capabilities: new Set(manifests.flatMap((manifest) => manifest.capabilities ?? []).map(({ key }) => key)),
    commands: new Map(commands.map(({ key, capability }) => [key, capability ?? null])),
  };
}

export interface ChangeRequest {
  readonly guildId: string;
  readonly actor: { readonly userId: string; readonly roleIds: readonly string[] };
  readonly snapshot: PermissionSnapshot;
  readonly wanted: PermissionSet;
  readonly catalog: PermissionCatalog;
}

type Change = 'added' | 'changed' | 'removed';
type Edit<Entry> = { readonly change: Change; readonly entry: Entry };

// What the entries differ in: an entry sent back unchanged is in neither list and needs nothing.
function diff<Entry>(
  stored: readonly Entry[],
  wanted: readonly Entry[],
  key: (entry: Entry) => string,
  same: (a: Entry, b: Entry) => boolean,
): Edit<Entry>[] {
  const before = new Map(stored.map((entry) => [key(entry), entry]));
  const kept = new Set(wanted.map(key));
  const saved = wanted.flatMap((entry): Edit<Entry>[] => {
    const old = before.get(key(entry));
    if (!old) return [{ change: 'added', entry }];
    return same(old, entry) ? [] : [{ change: 'changed', entry }];
  });
  const removed = stored.filter((entry) => !kept.has(key(entry)));
  return [...saved, ...removed.map((entry) => ({ change: 'removed' as const, entry }))];
}

const grantKey = ({ roleId, capability }: GrantEntry) => `${roleId} ${capability}`;
const ruleKey = (rule: CommandRuleEntry) => `${rule.commandKey} ${rule.subjectType} ${rule.subjectId}`;

function judge({ guildId, actor, snapshot, catalog }: ChangeRequest) {
  const roles: Roles = new Map(snapshot.roles.map((role) => [role.roleId, role]));
  const channels = new Set(snapshot.channelIds);
  const isOwner = actor.userId === snapshot.ownerId;
  const held = [guildId, ...actor.roleIds];

  const holds = (capability: string): boolean => {
    const { Administrator, ManageGuild } = DANGEROUS_PERMISSIONS;
    const permissions = effectivePermissions(roles, guildId, actor.roleIds);
    if (isSetupCapability(capability) && (permissions & (Administrator | ManageGuild)) !== 0n) return true;
    const own = snapshot.stored.grants.filter((g) => g.capability === capability && held.includes(g.roleId));
    return own.length > 0 && own.every(({ effect }) => effect === 'allow');
  };

  // A role that no longer exists has no position to compare.
  const isBelow = (roleId: string) => {
    const role = roles.get(roleId);
    return !role || highestPosition(roles, actor.roleIds) > role.position;
  };

  const may = (capability: string | null, roleId: string | null): ChangeRefusal | null => {
    if (isOwner) return null;
    if (capability !== null && !holds(capability)) return 'denied';
    return roleId === null || isBelow(roleId) ? null : 'role_above_you';
  };

  return {
    grant({ change, entry }: Edit<GrantEntry>): ChangeRefusal | null {
      const exists = catalog.capabilities.has(entry.capability) && roles.has(entry.roleId);
      if (change !== 'removed' && !exists) return 'unknown_entry';
      return may(entry.capability, entry.roleId);
    },
    rule({ change, entry }: Edit<CommandRuleEntry>): ChangeRefusal | null {
      const { commandKey, subjectType, subjectId } = entry;
      const capability = catalog.commands.get(commandKey);
      if (change !== 'removed') {
        if (acceptsNoCommandRule(commandKey)) return 'rule_not_allowed';
        const subjects = subjectType === 'role' ? roles : channels;
        if (capability === undefined || !subjects.has(subjectId)) return 'unknown_entry';
      }
      return may(capability ?? null, subjectType === 'role' ? subjectId : null);
    },
  };
}

const grantAudit = ({ change, entry }: Edit<GrantEntry>): AuditEntry => ({
  targetKind: 'role',
  targetId: entry.roleId,
  detail: { change, capability: entry.capability, effect: entry.effect },
});

const ruleAudit = ({ change, entry }: Edit<CommandRuleEntry>): AuditEntry => ({
  targetKind: entry.subjectType,
  targetId: entry.subjectId,
  detail: { change, commandKey: entry.commandKey, effect: entry.effect, cooldownSeconds: entry.cooldownSeconds },
});

/** What to write, or the first entry the actor may not touch, and why: then nothing is written. */
export function planPermissionChange(request: ChangeRequest): PermissionPlan<ChangeRefusal> {
  const { snapshot, wanted } = request;
  const grants = diff(snapshot.stored.grants, wanted.grants, grantKey, (a, b) => a.effect === b.effect);
  const rules = diff(
    snapshot.stored.commandRules,
    wanted.commandRules,
    ruleKey,
    (a, b) => a.effect === b.effect && a.cooldownSeconds === b.cooldownSeconds,
  );
  const check = judge(request);
  const judged = [
    ...grants.map((edit) => [check.grant(edit), grantAudit(edit)] as const),
    ...rules.map((edit) => [check.rule(edit), ruleAudit(edit)] as const),
  ];
  for (const [refusal, refused] of judged) if (refusal) return { refusal, refused };
  const split = <Entry>(edits: readonly Edit<Entry>[]) => ({
    removed: edits.filter(({ change }) => change === 'removed').map(({ entry }) => entry),
    saved: edits.filter(({ change }) => change !== 'removed').map(({ entry }) => entry),
  });
  const [grantChanges, ruleChanges] = [split(grants), split(rules)];
  return {
    changes: {
      removedGrants: grantChanges.removed,
      savedGrants: grantChanges.saved,
      removedRules: ruleChanges.removed,
      savedRules: ruleChanges.saved,
    },
    entries: judged.map(([, entry]) => entry),
  };
}
