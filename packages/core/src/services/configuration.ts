import type { Authorize, Locale, ModuleManifest, SettingsDeclaration } from '@empirecommunity/bot-contracts';
import { loadModuleSwitch, loadSetting, type Pool, saveModuleSwitch, saveSetting } from '@empirecommunity/bot-db';

import { errorSummary, type Logger } from '../logger.js';
import { auditOf, isRevision, type Outcome, refuse, requestFor, type Staff } from './staff.js';

/** Module switches, module settings and the server language (docs/contracts/module.md, "Settings and switches"). */

const CORE = 'core';
const MANAGE = 'core.modules.manage';

/** Stored settings that do not validate fail the operation; they are never replaced by the defaults. */
export class InvalidSettingsError extends Error {
  readonly code = 'settings_invalid';
  constructor(readonly moduleId: string) {
    super(`the stored settings of module ${moduleId} do not validate`);
  }
}

export interface Settings {
  /** 0 when the server has stored none and these are the defaults. */
  readonly revision: number;
  readonly value: Readonly<Record<string, unknown>>;
}

interface Switching {
  readonly guildId: string;
  readonly moduleId: string;
  readonly staff: Staff;
}

export interface ConfigurationService {
  isModuleEnabled(query: { readonly guildId: string; readonly moduleId: string }): Promise<boolean>;
  setModuleEnabled(request: Switching & { readonly enabled: boolean }): Promise<Outcome>;
  readSettings(query: { readonly guildId: string; readonly moduleId: string }): Promise<Settings>;
  writeSettings(
    request: Switching & { readonly revision: number; readonly value: unknown },
  ): Promise<Outcome<{ revision: number }>>;
  setServerLocale(request: Omit<Switching, 'moduleId'> & { readonly locale: Locale }): Promise<Outcome>;
}

export function createConfigurationService(deps: {
  readonly pool: Pool;
  readonly authorize: Authorize;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly logger: Logger;
}): ConfigurationService {
  const { pool, authorize, logger } = deps;
  const modules = new Map(deps.manifests.map((manifest) => [manifest.id, manifest]));

  const declarationOf = (moduleId: string): SettingsDeclaration => {
    const settings = modules.get(moduleId)?.settings;
    if (!settings) throw new Error(`module ${moduleId} declares no settings`);
    return settings;
  };

  const allowed = async (guildId: string, staff: Staff, capability: string) => {
    const decision = await authorize(requestFor(guildId, staff, capability));
    return decision.allowed ? null : ({ ok: false, reasonKey: decision.reasonKey } as const);
  };

  return {
    // The core is always on.
    isModuleEnabled: async ({ guildId, moduleId }) =>
      moduleId === CORE || (await loadModuleSwitch(pool, guildId, moduleId)),

    async setModuleEnabled({ guildId, moduleId, enabled, staff }) {
      if (moduleId === CORE || !modules.has(moduleId)) return refuse('unknown_module');
      const denied = await allowed(guildId, staff, MANAGE);
      if (denied) return denied;
      await saveModuleSwitch(pool, auditOf(guildId, staff, MANAGE), moduleId, enabled);
      return { ok: true };
    },

    async readSettings({ guildId, moduleId }) {
      const { schema, defaults, version, upgrade } = declarationOf(moduleId);
      const stored = await loadSetting(pool, guildId, moduleId);
      if (!stored) return { revision: 0, value: schema.parse(defaults) };
      const { data, schemaVersion, revision } = stored;
      let failure: ReturnType<typeof errorSummary> | undefined;
      // Data of a later version is not known to this one.
      if (schemaVersion <= version) {
        try {
          const parsed = schema.safeParse(schemaVersion < version ? upgrade(data, schemaVersion) : data);
          if (parsed.success) return { revision, value: parsed.data };
        } catch (error) {
          // An upgrade that throws is stored data that does not validate.
          failure = errorSummary(error);
        }
      }
      logger.error('settings.invalid', { guildId, module: moduleId, ...failure });
      throw new InvalidSettingsError(moduleId);
    },

    async writeSettings({ guildId, moduleId, revision, value, staff }) {
      const { schema, version, capability } = declarationOf(moduleId);
      const denied = await allowed(guildId, staff, capability);
      if (denied) return denied;
      const parsed = schema.safeParse(value);
      if (!parsed.success || !isRevision(revision)) return refuse('invalid_input');
      const setting = { moduleId, schemaVersion: version, data: parsed.data, expected: revision };
      const saved = await saveSetting(pool, auditOf(guildId, staff, capability), setting);
      return saved === null ? refuse('stale_revision') : { ok: true, revision: saved };
    },

    async setServerLocale({ guildId, locale, staff }) {
      const { schema, version } = declarationOf(CORE);
      const denied = await allowed(guildId, staff, MANAGE);
      if (denied) return denied;
      const data = schema.safeParse({ locale });
      if (!data.success) return refuse('invalid_input');
      const setting = { moduleId: CORE, schemaVersion: version, data: data.data, expected: null };
      await saveSetting(pool, auditOf(guildId, staff, MANAGE), setting);
      return { ok: true };
    },
  };
}
