import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import type { DeclaredNames, WaitingNotice } from '@empirecommunity/bot-db';

/**
 * What is announced and with what words (docs/contracts/jobs.md, "Change alerts"). Pure. What a notice holds was
 * written by whoever made the change, a compromised process included: only identifiers are repeated.
 */

export interface AlertLine {
  /** An i18n key of the core. */
  readonly key: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

/** Sensitive capabilities, the commands that declare one, every module, and the settings keys each announces. */
export function declaredNames(manifests: readonly ModuleManifest[]): DeclaredNames {
  const capabilities = manifests.flatMap((manifest) => manifest.capabilities ?? []);
  const commands = manifests.flatMap((manifest) => manifest.commands ?? []);
  const sensitive = new Set(capabilities.filter((one) => one.sensitive).map(({ key }) => key));
  const namesOf = (capability: string | undefined) =>
    capability !== undefined && sensitive.has(capability) ? [capability] : [];
  return {
    permission_grant: Object.fromEntries(capabilities.map(({ key }) => [key, namesOf(key)])),
    command_rule: Object.fromEntries(commands.map(({ key, capability }) => [key, namesOf(capability)])),
    guild_module: Object.fromEntries(manifests.map(({ id }) => [id, [id]])),
    guild_setting: Object.fromEntries(manifests.map(({ id, settings }) => [id, [...(settings?.announce ?? [])]])),
  };
}

const IDENTIFIER = /^[A-Za-z0-9_.-]{1,100}$/;
export const identifier = (value: unknown): string =>
  typeof value === 'string' && IDENTIFIER.test(value) ? value : '?';

/** A list in a line, cut so that the line stays a message of its own. */
export const listed = (values: readonly string[], most: number): string =>
  [...values.slice(0, most), ...(values.length > most ? [`+${values.length - most}`] : [])].join(', ');

const CHANGES: ReadonlyMap<string, string> = new Map([
  ['insert', 'added'],
  ['update', 'changed'],
  ['delete', 'removed'],
]);

function settingLine({ key, names, operation }: WaitingNotice, by: string): AlertLine {
  const module = identifier(key['moduleId']);
  const changed = Array.isArray(key['changedKeys']) ? key['changedKeys'].map(identifier) : [];
  // Counted under the module itself: the whole row was written or removed, or its schema version changed.
  const whole = operation !== 'update' && (names === null || names.includes(module));
  if (whole || key['versionChanged'] === true) {
    const keys = changed.length === 0 ? '-' : listed(changed, 10);
    return { key: `core.alerts.settingSchema.${CHANGES.get(operation) ?? 'changed'}`, params: { module, keys, by } };
  }
  if (changed.length === 0) return { key: 'core.alerts.settingVersion', params: { module, by } };
  // Of a declared module the announced keys; of one nobody declares, all of them.
  const shown = names?.map((name) => identifier(name.slice(module.length + 1))) ?? changed;
  return { key: 'core.alerts.setting', params: { module, keys: listed(shown, 10), by } };
}

export function lineOf(notice: WaitingNotice): AlertLine {
  const { table, operation, key } = notice;
  const by = identifier(notice.dbRole);
  const change = CHANGES.get(operation) ?? 'changed';
  if (table === 'permission_grant') {
    const params = { capability: identifier(key['capability']), role: identifier(key['roleId']), by };
    return { key: `core.alerts.grant.${change}`, params };
  }
  if (table === 'command_rule') {
    const subject = key['subjectType'] === 'channel' ? 'channelRule' : 'roleRule';
    const params = { command: identifier(key['commandKey']), id: identifier(key['subjectId']), by };
    return { key: `core.alerts.${subject}.${change}`, params };
  }
  if (table === 'guild_setting') return settingLine(notice, by);
  return { key: 'core.alerts.module', params: { module: identifier(key['moduleId']), by } };
}
