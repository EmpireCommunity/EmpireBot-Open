import {
  type AutocompleteHandler,
  type BotPart,
  type CommandDeclaration,
  type CommandHandler,
  type ComponentDeclaration,
  type ComponentHandler,
  type ModalHandler,
  type ModuleManifest,
  moduleManifestSchema,
} from '@empirecommunity/bot-contracts';
import type { Translator } from '@empirecommunity/bot-i18n';

import { slashPath } from './command-names.js';
import { buildCommandPayloads, menuName, permissionBits } from './payloads.js';

/** What the router looks things up in. Building it runs the boot checks: any failure stops the process. */

export interface InstalledModule {
  readonly manifest: ModuleManifest;
  /** Absent for a module with nothing to handle, such as the core manifest. */
  readonly bot?: BotPart;
}

export type CommandType = 'chat' | 'user' | 'message';

export interface CommandEntry {
  readonly moduleId: string;
  readonly declaration: CommandDeclaration;
  readonly handler: CommandHandler;
  readonly autocomplete: AutocompleteHandler | null;
}

export type ComponentEntry = { readonly moduleId: string; readonly declaration: ComponentDeclaration } & (
  | { readonly kind: 'component'; readonly handler: ComponentHandler }
  | { readonly kind: 'modal'; readonly handler: ModalHandler }
);

export interface Registry {
  /** `name` is the command path for a slash command, and the English name for the others. */
  command(type: CommandType, name: string): CommandEntry | undefined;
  component(moduleId: string, action: string): ComponentEntry | undefined;
}

// Exactly the handlers the manifest calls for: a missing one and an extra one are both mistakes.
function handlersFor<T>(
  moduleId: string,
  what: string,
  declared: readonly string[],
  given: Readonly<Record<string, T>> | undefined,
): (name: string) => T {
  const handlers = new Map(Object.entries(given ?? {}));
  const extra = [...handlers.keys()].filter((name) => !declared.includes(name));
  if (extra.length > 0) throw new Error(`module ${moduleId}: ${what} handler without a declaration: ${extra[0]}`);
  const find = (name: string) => {
    const handler = handlers.get(name);
    if (handler === undefined) throw new Error(`module ${moduleId}: no ${what} handler for ${name}`);
    return handler;
  };
  declared.forEach(find);
  return find;
}

function commandEntries({ manifest, bot }: InstalledModule, translator: Translator): [string, CommandEntry][] {
  const commands = manifest.commands ?? [];
  const keys = commands.map(({ key }) => key);
  const completed = commands.filter((command) => command.options?.some((option) => option.autocomplete));
  const handler = handlersFor(manifest.id, 'command', keys, bot?.commands);
  const autocomplete = handlersFor(
    manifest.id,
    'autocomplete',
    completed.map(({ key }) => key),
    bot?.autocomplete,
  );
  return commands.map((declaration) => {
    const type = declaration.type ?? 'chat';
    const name = type === 'chat' ? slashPath(declaration.key) : menuName(translator, declaration.key);
    const entry: CommandEntry = {
      moduleId: manifest.id,
      declaration,
      handler: handler(declaration.key),
      autocomplete: completed.includes(declaration) ? autocomplete(declaration.key) : null,
    };
    return [`${type}:${name}`, entry];
  });
}

function checkModalTexts(moduleId: string, component: ComponentDeclaration, translator: Translator): void {
  const base = `${moduleId}.components.${component.action}`;
  const keys = [`${base}.title`, ...(component.fields ?? []).map((field) => `${base}.fields.${field.id}`)];
  for (const locale of ['en', 'pt-BR']) {
    const wrong = keys.find((key) => {
      const text = translator.find(locale, key);
      return text === null || text.length === 0 || text.length > 45;
    });
    if (wrong) throw new Error(`catalog ${locale}: ${wrong} must exist and have 1 to 45`);
  }
}

function componentEntries({ manifest, bot }: InstalledModule, translator: Translator): [string, ComponentEntry][] {
  const components = manifest.components ?? [];
  const modals = components.filter(({ type }) => type === 'modal');
  const others = components.filter(({ type }) => type !== 'modal');
  const component = handlersFor(
    manifest.id,
    'component',
    others.map(({ action }) => action),
    bot?.components,
  );
  const modal = handlersFor(
    manifest.id,
    'modal',
    modals.map(({ action }) => action),
    bot?.modals,
  );
  modals.forEach((declaration) => checkModalTexts(manifest.id, declaration, translator));
  return components.map((declaration) => {
    const shared = { moduleId: manifest.id, declaration };
    const entry: ComponentEntry =
      declaration.type === 'modal'
        ? { ...shared, kind: 'modal', handler: modal(declaration.action) }
        : { ...shared, kind: 'component', handler: component(declaration.action) };
    return [`${manifest.id}:${declaration.action}`, entry];
  });
}

export function createRegistry(modules: readonly InstalledModule[], translator: Translator): Registry {
  for (const { manifest, bot } of modules) {
    moduleManifestSchema.parse(manifest);
    // "bot" is the slash command of the core.
    if (manifest.id === 'bot') throw new Error('the module id bot is reserved');
    permissionBits(manifest.botPermissions ?? []);
    if (bot && bot.moduleId !== manifest.id) {
      throw new Error(`module ${manifest.id}: the bot part is of module ${bot.moduleId}`);
    }
  }
  const ids = modules.map(({ manifest }) => manifest.id);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice !== undefined) throw new Error(`module ${twice} is installed twice`);

  // Throws on a missing text and on every limit Discord puts on command definitions.
  buildCommandPayloads(
    modules.map(({ manifest }) => manifest),
    translator,
    'global',
  );
  const commands = new Map(modules.flatMap((module) => commandEntries(module, translator)));
  const components = new Map(modules.flatMap((module) => componentEntries(module, translator)));
  return {
    command: (type, name) => commands.get(`${type}:${name}`),
    component: (moduleId, action) => components.get(`${moduleId}:${action}`),
  };
}
