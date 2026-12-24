import type {
  Authorize,
  Locale,
  ModuleManifest,
  RolePurpose,
  SettingsDeclaration,
} from "@empirecommunity/bot-contracts";
import {
  type Client,
  loadModuleSwitch,
  loadRoleStanding,
  loadSetting,
  lockRevision,
  type Pool,
  saveModuleSwitch,
  saveSetting,
} from "@empirecommunity/bot-db";

import type { Logger } from "../logger.js";
import {
  parseSettings,
  powerListing,
  rolesIn,
  selfGivenRoles,
} from "./settings.js";
import {
  auditOf,
  type Failure,
  isRevision,
  type Outcome,
  refuse,
  requestFor,
  type Staff,
} from "./staff.js";

/** Module switches, module settings and the server language (docs/contracts/module.md, "Settings and switches"). */

const CORE = "core";
const MANAGE = "core.modules.manage";

/** Stored settings that do not validate fail the operation; they are never replaced by the defaults. */
export class InvalidSettingsError extends Error {
  readonly code = "settings_invalid";
  constructor(readonly moduleId: string) {
    super(`the stored settings of module ${moduleId} do not validate`);
  }
}

export interface Settings {
  /** 0 when the server has stored none and these are the defaults. */
  readonly revision: number;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface ModuleSwitch {
  readonly moduleId: string;
  readonly enabled: boolean;
}

interface Switching {
  readonly guildId: string;
  readonly moduleId: string;
  readonly staff: Staff;
}

export interface ConfigurationService {
  /** For staff: the installed modules that can be switched, and whether each is on. */
  listModules(
    request: Omit<Switching, "moduleId">,
  ): Promise<Outcome<{ modules: readonly ModuleSwitch[] }>>;
  /** For staff: `readSettings` behind the check of the module's settings capability. */
  viewSettings(request: Switching): Promise<Outcome<Settings>>;
  isModuleEnabled(query: {
    readonly guildId: string;
    readonly moduleId: string;
  }): Promise<boolean>;
  setModuleEnabled(
    request: Switching & { readonly enabled: boolean },
  ): Promise<Outcome>;
  readSettings(query: {
    readonly guildId: string;
    readonly moduleId: string;
  }): Promise<Settings>;
  /**
   * A role added to a setting that gives power, or that members get by themselves, is checked first. `confirmed`
   * accepts what cannot be checked: members who hold the role already, and channels hidden from the bot.
   */
  writeSettings(
    request: Switching & {
      readonly revision: number;
      readonly value: unknown;
      readonly confirmed?: boolean;
    },
  ): Promise<Outcome<{ revision: number }>>;
  setServerLocale(
    request: Omit<Switching, "moduleId"> & { readonly locale: Locale },
  ): Promise<Outcome>;
}

// The core is always on, and a manifest that only holds data about people has nothing to turn on.
const isSwitchable = ({
  id,
  commands,
  components,
  capabilities,
  settings,
  queues,
}: ModuleManifest) =>
  id !== CORE &&
  [commands, components, capabilities, settings, queues].some(
    (feature) => feature !== undefined,
  );

export function createConfigurationService(deps: {
  readonly pool: Pool;
  readonly authorize: Authorize;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly logger: Logger;
}): ConfigurationService {
  const { pool, authorize, logger } = deps;
  const modules = new Map(
    deps.manifests.map((manifest) => [manifest.id, manifest]),
  );

  const declarationOf = (moduleId: string): SettingsDeclaration => {
    const settings = modules.get(moduleId)?.settings;
    if (!settings) throw new Error(`module ${moduleId} declares no settings`);
    return settings;
  };

  const allowed = async (guildId: string, staff: Staff, capability: string) => {
    const decision = await authorize(requestFor(guildId, staff, capability));
    return decision.allowed
      ? null
      : ({ ok: false, reasonKey: decision.reasonKey } as const);
  };

  const powering = deps.manifests.filter(
    ({ settings }) => settings?.powerRoles?.length,
  );
  const offering = deps.manifests.filter(
    ({ settings }) => Object.keys(settings?.selfRoles ?? {}).length > 0,
  );
  const read = [...new Set([...powering, ...offering].map(({ id }) => id))];

  interface Added {
    /** Roles that members will get by themselves, and how. */
    readonly offered: readonly {
      readonly roleId: string;
      readonly purpose: RolePurpose;
    }[];
    /** Roles that get power or exemption. */
    readonly powered: readonly string[];
  }

  // Only what is new: an entry left unchanged is not checked against who saves the rest. Null when what is stored is not
  // the revision the writer read: what is new to it cannot be told.
  async function addedRoles(
    guildId: string,
    moduleId: string,
    declaration: SettingsDeclaration,
    value: Readonly<Record<string, unknown>>,
    revision: number,
  ): Promise<Added | null> {
    const { powerRoles = [], selfRoles = {} } = declaration;
    if (powerRoles.length === 0 && Object.keys(selfRoles).length === 0)
      return { offered: [], powered: [] };
    const read = await loadSetting(pool, guildId, moduleId);
    if ((read?.revision ?? 0) !== revision) return null;
    const stored = parseSettings(declaration, read);
    const before = stored.ok ? stored.value : {};
    const added = (key: string) => {
      const had = rolesIn(before, key);
      return rolesIn(value, key).filter((roleId) => !had.includes(roleId));
    };
    return {
      offered: Object.entries(selfRoles).flatMap(([key, purpose]) =>
        added(key).map((roleId) => ({ roleId, purpose })),
      ),
      powered: [...new Set(powerRoles.flatMap(added))],
    };
  }

  // Under the permission revision lock, so that a grant and a setting cannot cross.
  async function checkRoles(
    client: Client,
    guildId: string,
    { offered, powered }: Added,
    confirmed: boolean,
  ): Promise<
    Failure | { readonly ok: true; readonly detail: Record<string, number> }
  > {
    await lockRevision(client, guildId);
    const offeredIds = offered.map(({ roleId }) => roleId);
    const standing = await loadRoleStanding(
      client,
      guildId,
      [...offeredIds, ...powered],
      read,
    );
    // authorize read grants and power settings before the lock: they are read again under it.
    if (standing.granted.some((roleId) => offeredIds.includes(roleId)))
      return refuse("role_grants");
    const listing =
      offeredIds.length > 0
        ? powerListing(powering, standing.settings, offeredIds)
        : [];
    if (!listing) return refuse("permissions_unavailable");
    if (listing.length > 0) return refuse("role_grants");
    const selfGiven = selfGivenRoles(offering, standing.settings);
    const taken = powered.find((roleId) => selfGiven.has(roleId));
    if (taken !== undefined)
      return {
        ...refuse("role_self_given"),
        params: { setting: selfGiven.get(taken) ?? "" },
      };
    const hidden = offeredIds.length > 0 ? standing.hiddenChannels : 0;
    if (!confirmed && (standing.holders > 0 || hidden > 0)) {
      return {
        ...refuse("confirm_role_settings"),
        params: { holders: standing.holders, hidden },
      };
    }
    return { ok: true, detail: hidden > 0 ? { hiddenChannels: hidden } : {} };
  }

  const service: ConfigurationService = {
    async listModules({ guildId, staff }) {
      const denied = await allowed(guildId, staff, MANAGE);
      if (denied) return denied;
      const ids = [...modules.values()]
        .filter(isSwitchable)
        .map(({ id }) => id);
      const states = ids.map(async (moduleId) => ({
        moduleId,
        enabled: await loadModuleSwitch(pool, guildId, moduleId),
      }));
      return { ok: true, modules: await Promise.all(states) };
    },

    async viewSettings({ guildId, moduleId, staff }) {
      const denied = await allowed(
        guildId,
        staff,
        declarationOf(moduleId).capability,
      );
      return (
        denied ?? {
          ok: true,
          ...(await service.readSettings({ guildId, moduleId })),
        }
      );
    },

    // The core is always on.
    isModuleEnabled: async ({ guildId, moduleId }) =>
      moduleId === CORE || (await loadModuleSwitch(pool, guildId, moduleId)),

    async setModuleEnabled({ guildId, moduleId, enabled, staff }) {
      const manifest = modules.get(moduleId);
      if (!manifest || !isSwitchable(manifest)) return refuse("unknown_module");
      const denied = await allowed(guildId, staff, MANAGE);
      if (denied) return denied;
      await saveModuleSwitch(
        pool,
        auditOf(guildId, staff, MANAGE),
        moduleId,
        enabled,
      );
      return { ok: true };
    },

    async readSettings({ guildId, moduleId }) {
      const stored = await loadSetting(pool, guildId, moduleId);
      const parsed = parseSettings(declarationOf(moduleId), stored);
      if (parsed.ok)
        return { revision: stored?.revision ?? 0, value: parsed.value };
      logger.error("settings.invalid", {
        guildId,
        module: moduleId,
        ...parsed.failure,
      });
      throw new InvalidSettingsError(moduleId);
    },

    async writeSettings({
      guildId,
      moduleId,
      revision,
      value,
      staff,
      confirmed = false,
    }) {
      const declaration = declarationOf(moduleId);
      const { schema, version, capability } = declaration;
      const denied = await allowed(guildId, staff, capability);
      if (denied) return denied;
      const parsed = schema.safeParse(value);
      if (!parsed.success || !isRevision(revision))
        return refuse("invalid_input");
      const roles = await addedRoles(
        guildId,
        moduleId,
        declaration,
        parsed.data,
        revision,
      );
      if (!roles) return refuse("stale_revision");
      // The stored settings cannot say it yet of a role new to both.
      if (roles.offered.some(({ roleId }) => roles.powered.includes(roleId)))
        return refuse("role_grants");
      // Nobody offers a role they could not give: the staff member's row and that of the way it will be given.
      // Together, so that Discord is asked for the channels once.
      const decisions = await Promise.all(
        roles.offered.map(({ roleId, purpose }) =>
          authorize({
            ...requestFor(guildId, staff, capability),
            target: { roleId, purpose },
          }),
        ),
      );
      const denial = decisions.find((decision) => !decision.allowed);
      if (denial && !denial.allowed)
        return { ok: false, reasonKey: denial.reasonKey };
      const setting = {
        moduleId,
        schemaVersion: version,
        data: parsed.data,
        expected: revision,
      };
      let refused: Failure | undefined;
      const saved = await saveSetting(
        pool,
        auditOf(guildId, staff, capability),
        setting,
        async (client) => {
          if (roles.offered.length === 0 && roles.powered.length === 0)
            return {};
          const checked = await checkRoles(client, guildId, roles, confirmed);
          if (checked.ok) return checked.detail;
          refused = checked;
          return null;
        },
      );
      if (refused) return refused;
      return saved === null
        ? refuse("stale_revision")
        : { ok: true, revision: saved };
    },

    async setServerLocale({ guildId, locale, staff }) {
      const { schema, version } = declarationOf(CORE);
      const denied = await allowed(guildId, staff, MANAGE);
      if (denied) return denied;
      const data = schema.safeParse({ locale });
      if (!data.success) return refuse("invalid_input");
      const setting = {
        moduleId: CORE,
        schemaVersion: version,
        data: data.data,
        expected: null,
      };
      await saveSetting(pool, auditOf(guildId, staff, MANAGE), setting);
      return { ok: true };
    },
  };
  return service;
}
