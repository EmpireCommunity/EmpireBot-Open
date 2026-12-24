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
import { holdsCapability } from '../authorization/holding.js';
import { highestPosition, type Roles } from '../authorization/roles.js';

/**
 * Who may add, change or remove each grant and command rule (docs/contracts/permissions.md, "Changing grants and
 * command rules"). Pure: the snapshot was read under the lock of the revision. It never asks authorize about a role:
 * the check on giving a role would refuse @everyone, and the rules of a role are not the giving of it.
 */

export type ChangeRefusal =
  | 'denied'
  | 'role_above_you'
  | 'unknown_entry'
  | 'rule_not_allowed'
  | 'role_self_given'
  /** Not refused: it needs the actor to say yes, knowing that members hold the role already. */
  | 'confirm_role_held';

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
  /** Role id to the setting by which members get it by themselves. */
  readonly selfGiven: ReadonlyMap<string, string>;
  readonly confirmed: boolean;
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

// A new `allow`, one that was a `deny` included.
const adds = ({ change, entry }: Edit<GrantEntry>) => change !== 'removed' && entry.effect === 'allow';

function judge({ guildId, actor, snapshot, catalog, selfGiven }: ChangeRequest) {
  const roles: Roles = new Map(snapshot.roles.map((role) => [role.roleId, role]));
  const channels = new Set(snapshot.channelIds);
  const isOwner = actor.userId === snapshot.ownerId;

  const holds = (capability: string): boolean =>
    holdsCapability({ guildId, roles, roleIds: actor.roleIds, grants: snapshot.stored.grants }, capability);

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
    grant(edit: Edit<GrantEntry>): ChangeRefusal | null {
      const { change, entry } = edit;
      const exists = catalog.capabilities.has(entry.capability) && roles.has(entry.roleId);
      if (change !== 'removed' && !exists) return 'unknown_entry';
      const refused = may(entry.capability, entry.roleId);
      if (refused) return refused;
      return adds(edit) && selfGiven.has(entry.roleId) ? 'role_self_given' : null;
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

// These two come after the role or channel was found. Any other refused id is whatever was sent.
export const namesRealEntry = (refusal: ChangeRefusal | null): boolean =>
  refusal === 'denied' || refusal === 'role_above_you' || refusal === 'role_self_given';

// An audit detail holds flat values only: the ids go in one string, at most about 2 KB of it.
const MAX_REFUSED_IDS = 100;

// The first refused entry, with the ids of the roles and channels of all that were refused and how many they are.
function withRefusedIds(first: AuditEntry, judged: readonly (readonly [ChangeRefusal | null, AuditEntry])[]) {
  const ids = [...new Set(judged.filter(([refusal]) => namesRealEntry(refusal)).map(([, entry]) => entry.targetId))];
  if (ids.length === 0) return first;
  const refusedIds = ids.slice(0, MAX_REFUSED_IDS).join(' ');
  return { ...first, detail: { ...first.detail, refusedIds, refusedIdCount: ids.length } };
}

/**
 * What to write, or why nothing is written: the first entry the actor may not touch, its refusal, and the ids of every
 * one refused.
 */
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
  for (const [refusal, refused] of judged) {
    if (!refusal) continue;
    // The refusal names the setting that holds the role.
    const setting = refusal === 'role_self_given' ? request.selfGiven.get(refused.targetId) : undefined;
    const named = setting === undefined ? refused : { ...refused, detail: { ...refused.detail, setting } };
    return { refusal, refused: withRefusedIds(named, judged) };
  }
  const added = new Set(grants.filter(adds).map(({ entry }) => entry.roleId));
  const held = snapshot.holders.filter(({ roleId }) => added.has(roleId));
  if (held.length > 0 && !request.confirmed) return { refusal: 'confirm_role_held', held };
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
