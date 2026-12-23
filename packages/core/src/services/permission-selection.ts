import type { CommandRuleEntry, GrantEntry, PermissionSet } from '@empirecommunity/bot-contracts';

/**
 * One choice of a select menu as a change of the whole permission set. Pure: whether the actor may make the change is
 * decided by the writer (docs/contracts/permissions.md, "Changing grants and command rules").
 */

/** Discord lets a menu show and take this many. */
export const MAX_SELECTION = 25;

export type PermissionSubject =
  | { readonly kind: 'capability'; readonly key: string }
  | { readonly kind: 'command'; readonly key: string };

export type SubjectType = CommandRuleEntry['subjectType'];

export type PermissionEdit =
  /** `ids` are all the existing roles, or channels, that now have this effect. */
  | { readonly list: SubjectType; readonly effect: 'allow' | 'deny'; readonly ids: readonly string[] }
  /** `ids` are all the existing roles, or channels, that now have this cooldown. */
  | { readonly list: SubjectType; readonly cooldownSeconds: number; readonly ids: readonly string[] }
  /** Removes what names a role or channel that was deleted. */
  | { readonly removeGone: true };

export interface ExistingSubjects {
  readonly roleIds: readonly string[];
  readonly channelIds: readonly string[];
}

/** An entry of one capability or command, for one role or channel. */
export interface SubjectEntry {
  readonly subjectType: SubjectType;
  readonly subjectId: string;
  readonly effect: 'allow' | 'deny' | null;
  readonly cooldownSeconds: number | null;
}

const existsIn = (existing: ExistingSubjects) => {
  const roles = new Set(existing.roleIds);
  const channels = new Set(existing.channelIds);
  return (type: SubjectType, id: string) => (type === 'role' ? roles : channels).has(id);
};

/** The entries whose role or channel exists, and how many name one that does not. */
export function entriesOf(set: PermissionSet, subject: PermissionSubject, existing: ExistingSubjects) {
  const exists = existsIn(existing);
  const all: SubjectEntry[] =
    subject.kind === 'capability'
      ? set.grants
          .filter(({ capability }) => capability === subject.key)
          .map(({ roleId, effect }) => ({ subjectType: 'role', subjectId: roleId, effect, cooldownSeconds: null }))
      : set.commandRules.filter(({ commandKey }) => commandKey === subject.key);
  const entries = all.filter((entry) => exists(entry.subjectType, entry.subjectId));
  return { entries, gone: all.length - entries.length };
}

function editGrants(
  grants: readonly GrantEntry[],
  capability: string,
  edit: PermissionEdit,
  exists: (type: SubjectType, id: string) => boolean,
): GrantEntry[] | null {
  const own = (grant: GrantEntry) => grant.capability === capability;
  if ('removeGone' in edit) return grants.filter((grant) => !own(grant) || exists('role', grant.roleId));
  if (!('effect' in edit) || edit.list !== 'role') return null;
  const { effect, ids } = edit;
  const listed = (grant: GrantEntry) => own(grant) && grant.effect === effect && exists('role', grant.roleId);
  // More than a menu shows: the choice would drop what the member never saw.
  if (grants.filter(listed).length > MAX_SELECTION) return null;
  const chosen = new Set(ids);
  const kept = grants.filter((grant) => !own(grant) || (!chosen.has(grant.roleId) && !listed(grant)));
  return [...kept, ...ids.map((roleId) => ({ roleId, capability, effect }))];
}

function editRules(
  rules: readonly CommandRuleEntry[],
  commandKey: string,
  edit: PermissionEdit,
  exists: (type: SubjectType, id: string) => boolean,
): CommandRuleEntry[] | null {
  const own = (rule: CommandRuleEntry) => rule.commandKey === commandKey;
  if ('removeGone' in edit) return rules.filter((rule) => !own(rule) || exists(rule.subjectType, rule.subjectId));
  const { list, ids } = edit;
  // The one field a menu sets, the other is kept.
  const set = (value: boolean) =>
    'effect' in edit
      ? { effect: value ? edit.effect : null }
      : { cooldownSeconds: value ? edit.cooldownSeconds : null };
  const has = (rule: CommandRuleEntry) =>
    'effect' in edit ? rule.effect === edit.effect : rule.cooldownSeconds === edit.cooldownSeconds;
  const inList = (rule: CommandRuleEntry) => own(rule) && rule.subjectType === list;
  const shown = rules.filter((rule) => inList(rule) && has(rule) && exists(list, rule.subjectId));
  if (shown.length > MAX_SELECTION) return null;

  const chosen = new Set(ids);
  const next = rules.flatMap((rule): CommandRuleEntry[] => {
    if (!inList(rule)) return [rule];
    if (chosen.has(rule.subjectId)) return [{ ...rule, ...set(true) }];
    if (!shown.includes(rule)) return [rule];
    const cleared = { ...rule, ...set(false) };
    return cleared.effect === null && cleared.cooldownSeconds === null ? [] : [cleared];
  });
  const stored = new Set(rules.filter(inList).map(({ subjectId }) => subjectId));
  const added = ids
    .filter((id) => !stored.has(id))
    .map((subjectId) => ({
      commandKey,
      subjectType: list,
      subjectId,
      effect: null,
      cooldownSeconds: null,
      ...set(true),
    }));
  return [...next, ...added];
}

/**
 * The roles or channels a menu showed as chosen that the choice no longer holds. A menu can drop one its member cannot
 * see, so none goes unsaid.
 */
export function clearedBy(
  set: PermissionSet,
  subject: PermissionSubject,
  edit: PermissionEdit,
  existing: ExistingSubjects,
): string[] {
  if ('removeGone' in edit) return [];
  const chosen = new Set(edit.ids);
  const shown = (entry: SubjectEntry) =>
    entry.subjectType === edit.list &&
    ('effect' in edit ? entry.effect === edit.effect : entry.cooldownSeconds === edit.cooldownSeconds);
  const { entries } = entriesOf(set, subject, existing);
  return entries.filter((entry) => shown(entry) && !chosen.has(entry.subjectId)).map(({ subjectId }) => subjectId);
}

/** The set as it would be, or null for a choice that cannot be applied. */
export function applyEdit(
  { grants, commandRules }: PermissionSet,
  subject: PermissionSubject,
  edit: PermissionEdit,
  existing: ExistingSubjects,
): PermissionSet | null {
  const exists = existsIn(existing);
  if (subject.kind === 'capability') {
    const next = editGrants(grants, subject.key, edit, exists);
    return next && { grants: next, commandRules };
  }
  const next = editRules(commandRules, subject.key, edit, exists);
  return next && { grants, commandRules: next };
}
