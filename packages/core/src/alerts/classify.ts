import type { ChangeNotice, ModuleManifest } from '@empirecommunity/bot-contracts';

/**
 * Which recorded changes are announced, and with what words (docs/contracts/jobs.md, "Change alerts"). Pure. What a
 * notice holds was written by whoever made the change, a compromised process included: only identifiers are repeated.
 */

export interface AlertLine {
  /** An i18n key of the core. */
  readonly key: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

export interface AlertCatalog {
  /** Capability to whether it is sensitive. */
  readonly capabilities: ReadonlyMap<string, boolean>;
  /** Command to the capability it declares; null for a public one. */
  readonly commands: ReadonlyMap<string, string | null>;
  /** Module to the settings keys whose change it wants announced. */
  readonly settings: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface Classified {
  readonly sensitive: boolean;
  /**
   * What a summary counts it under: declared names only. None for what nobody declares, so that made-up names cannot
   * grow a summary.
   */
  readonly names: readonly string[];
  readonly by: string;
  readonly line: AlertLine;
}

export function alertCatalogOf(manifests: readonly ModuleManifest[]): AlertCatalog {
  const capabilities = manifests.flatMap((manifest) => manifest.capabilities ?? []);
  const commands = manifests.flatMap((manifest) => manifest.commands ?? []);
  return {
    capabilities: new Map(capabilities.map(({ key, sensitive }) => [key, sensitive])),
    commands: new Map(commands.map(({ key, capability }) => [key, capability ?? null])),
    settings: new Map(manifests.map(({ id, settings }) => [id, new Set(settings?.announce ?? [])])),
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

type Judged = Omit<Classified, 'by'>;

function grant({ key }: ChangeNotice, change: string, by: string, catalog: AlertCatalog): Judged {
  const capability = identifier(key['capability']);
  return {
    // One nobody declares is announced: it is not known to be harmless.
    sensitive: catalog.capabilities.get(capability) !== false,
    names: catalog.capabilities.has(capability) ? [capability] : [],
    line: { key: `core.alerts.grant.${change}`, params: { capability, role: identifier(key['roleId']), by } },
  };
}

function rule({ key }: ChangeNotice, change: string, by: string, catalog: AlertCatalog): Judged {
  const command = identifier(key['commandKey']);
  const capability = catalog.commands.get(command);
  const subject = key['subjectType'] === 'channel' ? 'channelRule' : 'roleRule';
  return {
    sensitive: capability === undefined || (capability !== null && catalog.capabilities.get(capability) !== false),
    names: capability === undefined ? [] : [capability ?? command],
    line: { key: `core.alerts.${subject}.${change}`, params: { command, id: identifier(key['subjectId']), by } },
  };
}

function setting({ key }: ChangeNotice, by: string, catalog: AlertCatalog): Judged {
  const module = identifier(key['moduleId']);
  const changed = Array.isArray(key['changedKeys']) ? key['changedKeys'].slice(0, 25).map(identifier) : [];
  const announced = changed.filter((name) => catalog.settings.get(module)?.has(name));
  const shown = announced.length > 0 ? announced : changed;
  return {
    sensitive: !catalog.settings.has(module) || announced.length > 0,
    names: announced.map((name) => `${module}.${name}`),
    line: { key: 'core.alerts.setting', params: { module, keys: listed(shown, 10), by } },
  };
}

function judge(notice: ChangeNotice, by: string, catalog: AlertCatalog): Judged {
  const change = CHANGES.get(notice.operation) ?? 'changed';
  if (notice.table === 'permission_grant') return grant(notice, change, by, catalog);
  if (notice.table === 'command_rule') return rule(notice, change, by, catalog);
  if (notice.table === 'guild_setting') return setting(notice, by, catalog);
  const module = identifier(notice.key['moduleId']);
  const names = catalog.settings.has(module) ? [module] : [];
  return { sensitive: true, names, line: { key: 'core.alerts.module', params: { module, by } } };
}

/** The same whoever wrote it, `bot` or a direct write: the line says which database role it was. */
export function classify(notice: ChangeNotice, catalog: AlertCatalog): Classified {
  const by = identifier(notice.dbRole);
  return { ...judge(notice, by, catalog), by };
}
