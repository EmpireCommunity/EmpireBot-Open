import type { ModuleManifest, SettingsDeclaration, StoredSetting } from '@empirecommunity/bot-contracts';

import { errorSummary } from '../logger.js';

export type ParsedSettings =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  /** `failure` is set when the upgrade threw. */
  | { readonly ok: false; readonly failure?: ReturnType<typeof errorSummary> };

/**
 * What is stored, upgraded to the version of the declaration and validated; the defaults when nothing is stored.
 * Data of a later version is not known to this one.
 */
export function parseSettings(declaration: SettingsDeclaration, stored: StoredSetting | null): ParsedSettings {
  const { schema, defaults, version, upgrade } = declaration;
  if (!stored) return { ok: true, value: schema.parse(defaults) };
  const { data, schemaVersion } = stored;
  if (schemaVersion > version) return { ok: false };
  try {
    const parsed = schema.safeParse(schemaVersion < version ? upgrade(data, schemaVersion) : data);
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
  } catch (error) {
    return { ok: false, failure: errorSummary(error) };
  }
}

/** The role ids under some keys of settings: each holds one id, a list of them or nothing. */
export function rolesIn(value: Readonly<Record<string, unknown>>, key: string): readonly string[] {
  const held = value[key];
  return (Array.isArray(held) ? held : [held]).filter((id) => typeof id === 'string');
}

export type StoredSettings = readonly (StoredSetting & { readonly moduleId: string })[];

/**
 * Role id to the `<module>.<key>` of the setting by which members get the role by themselves. Settings that cannot be
 * read name none: the check at each giving stands.
 */
export function selfGivenRoles(manifests: readonly ModuleManifest[], stored: StoredSettings): Map<string, string> {
  const found = new Map<string, string>();
  for (const { id, settings } of manifests) {
    if (!settings?.selfRoles) continue;
    const parsed = parseSettings(settings, stored.find(({ moduleId }) => moduleId === id) ?? null);
    if (!parsed.ok) continue;
    for (const key of Object.keys(settings.selfRoles)) {
      for (const roleId of rolesIn(parsed.value, key)) found.set(roleId, `${id}.${key}`);
    }
  }
  return found;
}

/** The settings whose `powerRoles` list one of the roles; null when those of a module cannot be read. */
export function powerListing(
  manifests: readonly ModuleManifest[],
  stored: StoredSettings,
  roleIds: readonly string[],
): readonly SettingsDeclaration[] | null {
  const found: SettingsDeclaration[] = [];
  for (const { id, settings } of manifests) {
    if (!settings?.powerRoles?.length) continue;
    const parsed = parseSettings(settings, stored.find(({ moduleId }) => moduleId === id) ?? null);
    if (!parsed.ok) return null;
    const listed = settings.powerRoles.flatMap((key) => rolesIn(parsed.value, key));
    if (listed.some((roleId) => roleIds.includes(roleId))) found.push(settings);
  }
  return found;
}
