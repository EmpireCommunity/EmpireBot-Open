import type { CommandDeclaration, CommandOptionDeclaration, ModuleManifest } from '@empirecommunity/bot-contracts';
import type { Translator } from '@empirecommunity/bot-i18n';
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ApplicationIntegrationType,
  InteractionContextType,
  PermissionFlagsBits,
} from 'discord.js';

import { commandTextKey, optionTextKey, slashRoot } from './command-names.js';

/**
 * Command definitions as Discord receives them, built from the manifests and the catalogs: English is the base text,
 * pt-BR goes in the localizations. Anything Discord would refuse throws here, at boot.
 */

type Localizations = Partial<Record<'pt-BR', string>>;

export interface ChoicePayload {
  name: string;
  name_localizations?: Localizations;
  value: string | number;
}

export interface OptionPayload {
  type: ApplicationCommandOptionType;
  name: string;
  name_localizations?: Localizations;
  description: string;
  description_localizations?: Localizations;
  required?: boolean;
  autocomplete?: boolean;
  choices?: ChoicePayload[];
  min_length?: number;
  max_length?: number;
  min_value?: number;
  max_value?: number;
  options?: OptionPayload[];
}

export interface CommandPayload {
  type: ApplicationCommandType;
  name: string;
  name_localizations?: Localizations;
  description?: string;
  description_localizations?: Localizations;
  options?: OptionPayload[];
  default_member_permissions?: string;
  contexts?: InteractionContextType[];
  integration_types?: ApplicationIntegrationType[];
}

const OPTION_TYPES = {
  string: ApplicationCommandOptionType.String,
  integer: ApplicationCommandOptionType.Integer,
  number: ApplicationCommandOptionType.Number,
  boolean: ApplicationCommandOptionType.Boolean,
  user: ApplicationCommandOptionType.User,
  channel: ApplicationCommandOptionType.Channel,
  role: ApplicationCommandOptionType.Role,
} as const;

// Discord: lowercase where the script has a lowercase form, no spaces.
const SLASH_NAME = /^[-_ʼ\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u;
const MAX_PER_LEVEL = 25;
const MAX_COMMAND_CHARACTERS = 8000;
const MAX_PER_TYPE = {
  [ApplicationCommandType.ChatInput]: 100,
  [ApplicationCommandType.User]: 15,
  [ApplicationCommandType.Message]: 15,
} as const;

function required(translator: Translator, locale: 'en' | 'pt-BR', key: string, limit: number): string {
  const text = translator.find(locale, key);
  if (text === null) throw new Error(`catalog ${locale} lacks ${key}`);
  if (text.length === 0 || text.length > limit) throw new Error(`catalog ${locale}: ${key} must have 1 to ${limit}`);
  return text;
}

function describe(translator: Translator, textKey: string) {
  const key = `${textKey}.description`;
  return {
    description: required(translator, 'en', key, 100),
    description_localizations: { 'pt-BR': required(translator, 'pt-BR', key, 100) },
  };
}

// The base name of a slash command is the manifest's: the router matches on it. Only pt-BR may rename it.
function slashName(translator: Translator, name: string, textKey: string) {
  const localized = translator.find('pt-BR', `${textKey}.name`);
  if (localized === null) return { name };
  if (!SLASH_NAME.test(localized) || localized !== localized.toLowerCase()) {
    throw new Error(`catalog pt-BR: ${textKey}.name is not a valid command name`);
  }
  return { name, name_localizations: { 'pt-BR': localized } };
}

function choicePayload(translator: Translator, textKey: string, value: string | number): ChoicePayload {
  const key = `${textKey}.choices.${value}`;
  if (typeof value === 'number' && (!Number.isInteger(value) || translator.find('en', key) === null)) {
    return { name: String(value), value };
  }
  return {
    name: required(translator, 'en', key, 100),
    name_localizations: { 'pt-BR': required(translator, 'pt-BR', key, 100) },
    value,
  };
}

function optionPayload(translator: Translator, commandKey: string, option: CommandOptionDeclaration): OptionPayload {
  const textKey = optionTextKey(commandKey, option.name);
  const limits = {
    min_length: option.minLength,
    max_length: option.maxLength,
    min_value: option.minValue,
    max_value: option.maxValue,
  };
  return {
    type: OPTION_TYPES[option.type],
    ...slashName(translator, option.name, textKey),
    ...describe(translator, textKey),
    required: option.required ?? false,
    ...(option.autocomplete && { autocomplete: true }),
    ...(option.choices && { choices: option.choices.map((value) => choicePayload(translator, textKey, value)) }),
    ...Object.fromEntries(Object.entries(limits).filter(([, value]) => value !== undefined)),
  };
}

const optionsOf = (translator: Translator, command: CommandDeclaration) =>
  (command.options ?? []).map((option) => optionPayload(translator, command.key, option));

/** The bitfield of permission names; a name Discord does not have throws. */
export function permissionBits(names: readonly string[]): string {
  const bits = names.map((name) => {
    if (!Object.hasOwn(PermissionFlagsBits, name)) throw new Error(`unknown permission ${name}`);
    return PermissionFlagsBits[name as keyof typeof PermissionFlagsBits];
  });
  return bits.reduce((all, bit) => all | bit, 0n).toString();
}

const permissionsOf = (names: readonly string[] | undefined) =>
  names === undefined ? {} : { default_member_permissions: permissionBits(names) };

// The subcommands, or groups of them, that live under `prefix`.
function subcommands(translator: Translator, commands: readonly CommandDeclaration[], prefix: string): OptionPayload[] {
  const depth = prefix.split('.').length;
  const names = [...new Set(commands.map(({ key }) => key.split('.')[depth] ?? ''))];
  if (names.length > MAX_PER_LEVEL) throw new Error(`${prefix} has more than ${MAX_PER_LEVEL} subcommands`);
  return names.map((name) => {
    const key = `${prefix}.${name}`;
    const textKey = commandTextKey(key);
    const leaf = commands.find((command) => command.key === key);
    const inside = commands.filter((command) => command.key.startsWith(`${key}.`));
    return {
      type: leaf ? ApplicationCommandOptionType.Subcommand : ApplicationCommandOptionType.SubcommandGroup,
      ...slashName(translator, name, textKey),
      ...describe(translator, textKey),
      options: leaf ? optionsOf(translator, leaf) : subcommands(translator, inside, key),
    };
  });
}

function chatCommands(translator: Translator, manifest: ModuleManifest): CommandPayload[] {
  const chat = (manifest.commands ?? []).filter((command) => (command.type ?? 'chat') === 'chat');
  if (chat.length === 0) return [];
  const textKey = commandTextKey(manifest.id);
  const root = chat.find((command) => command.key === manifest.id);
  return [
    {
      type: ApplicationCommandType.ChatInput,
      ...slashName(translator, slashRoot(manifest.id), textKey),
      ...describe(translator, textKey),
      options: root ? optionsOf(translator, root) : subcommands(translator, chat, manifest.id),
      ...permissionsOf(manifest.defaultMemberPermissions),
    },
  ];
}

/** The name of a user or message command, which is also how an interaction names it. */
export function menuName(translator: Translator, key: string): string {
  return required(translator, 'en', `${commandTextKey(key)}.name`, 32);
}

function menuCommands(translator: Translator, manifest: ModuleManifest): CommandPayload[] {
  return (manifest.commands ?? [])
    .filter((command) => command.type === 'user' || command.type === 'message')
    .map((command) => ({
      type: command.type === 'user' ? ApplicationCommandType.User : ApplicationCommandType.Message,
      name: menuName(translator, command.key),
      name_localizations: { 'pt-BR': required(translator, 'pt-BR', `${commandTextKey(command.key)}.name`, 32) },
      ...permissionsOf(command.defaultMemberPermissions),
    }));
}

type Sized = Partial<Pick<OptionPayload, 'name' | 'name_localizations' | 'description' | 'description_localizations'>> & {
  value?: string | number;
  options?: Sized[];
  choices?: Sized[];
};

const longest = (base: string | undefined, localized: Localizations | undefined) =>
  Math.max(base?.length ?? 0, localized?.['pt-BR']?.length ?? 0);

// As Discord counts: names, descriptions and values, and only the longest localization of each.
function characters(node: Sized): number {
  const own =
    longest(node.name, node.name_localizations) +
    longest(node.description, node.description_localizations) +
    String(node.value ?? '').length;
  return [...(node.options ?? []), ...(node.choices ?? [])].reduce((sum, child) => sum + characters(child), own);
}

type Named = Pick<OptionPayload, 'name' | 'name_localizations' | 'options'>;

// Siblings must differ in every language a member can see them in.
function checkNames(siblings: readonly Named[], where: string): void {
  for (const names of [
    siblings.map(({ name }) => name),
    siblings.map((sibling) => sibling.name_localizations?.['pt-BR'] ?? sibling.name),
  ]) {
    if (new Set(names).size !== names.length) throw new Error(`two ${where} have the same name`);
  }
  for (const sibling of siblings) checkNames(sibling.options ?? [], `options of ${sibling.name}`);
}

function checkLimits(payloads: readonly CommandPayload[]): void {
  for (const [type, limit] of Object.entries(MAX_PER_TYPE)) {
    const ofType = payloads.filter((payload) => payload.type === Number(type));
    if (ofType.length > limit) throw new Error(`more than ${limit} commands of type ${type}`);
    checkNames(ofType, `commands of type ${type}`);
  }
  const tooLong = payloads.find((payload) => characters(payload) > MAX_COMMAND_CHARACTERS);
  if (tooLong) throw new Error(`command ${tooLong.name} exceeds ${MAX_COMMAND_CHARACTERS} characters`);
}

/** `global` commands are for guild installs and guild use only; a guild registration takes neither field. */
export function buildCommandPayloads(
  manifests: readonly ModuleManifest[],
  translator: Translator,
  scope: 'global' | 'guild',
): CommandPayload[] {
  const payloads = manifests.flatMap((manifest) => [
    ...chatCommands(translator, manifest),
    ...menuCommands(translator, manifest),
  ]);
  checkLimits(payloads);
  if (scope === 'guild') return payloads;
  return payloads.map((payload) => ({
    ...payload,
    contexts: [InteractionContextType.Guild],
    integration_types: [ApplicationIntegrationType.GuildInstall],
  }));
}
