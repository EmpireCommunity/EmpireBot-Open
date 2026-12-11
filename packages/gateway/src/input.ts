import type {
  CommandOptionDeclaration,
  ModalFieldDeclaration,
  OptionValues,
} from '@empirecommunity/bot-contracts';
import {
  ApplicationCommandOptionType,
  type CommandInteractionOption,
  ComponentType,
  type ModalSubmitInteraction,
} from 'discord.js';

/**
 * What a member sent, checked again against the manifest: the limits Discord applies in its client are not trusted.
 * Null means refuse.
 */

const SNOWFLAKE = /^[0-9]{17,20}$/;
const MAX_STRING = 6000;
const MAX_SELECTED = 25;
const MAX_VALUE = 100;

const TYPES = {
  string: ApplicationCommandOptionType.String,
  integer: ApplicationCommandOptionType.Integer,
  number: ApplicationCommandOptionType.Number,
  boolean: ApplicationCommandOptionType.Boolean,
  user: ApplicationCommandOptionType.User,
  channel: ApplicationCommandOptionType.Channel,
  role: ApplicationCommandOptionType.Role,
} as const;

/** The subcommand names on the way to the options of the command that was used. */
export function commandPath(data: readonly CommandInteractionOption[]): {
  names: string[];
  options: readonly CommandInteractionOption[];
} {
  const [first] = data;
  const isSubcommand =
    first?.type === ApplicationCommandOptionType.Subcommand ||
    first?.type === ApplicationCommandOptionType.SubcommandGroup;
  if (!first || !isSubcommand) return { names: [], options: data };
  const inside = commandPath(first.options ?? []);
  return { names: [first.name, ...inside.names], options: inside.options };
}

function isString(value: unknown, option: CommandOptionDeclaration): boolean {
  return (
    typeof value === 'string' &&
    value.length >= (option.minLength ?? 0) &&
    value.length <= (option.maxLength ?? MAX_STRING)
  );
}

function isNumber(value: unknown, option: CommandOptionDeclaration): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (option.type === 'integer' && !Number.isSafeInteger(value)) return false;
  return value >= (option.minValue ?? -Infinity) && value <= (option.maxValue ?? Infinity);
}

function isValid(value: unknown, option: CommandOptionDeclaration): value is string | number | boolean {
  if (option.choices && !option.choices.includes(value as string | number)) return false;
  switch (option.type) {
    case 'string':
      return isString(value, option);
    case 'integer':
    case 'number':
      return isNumber(value, option);
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return typeof value === 'string' && SNOWFLAKE.test(value);
  }
}

export function readOptions(
  declared: readonly CommandOptionDeclaration[],
  received: readonly CommandInteractionOption[],
): OptionValues | null {
  const values: Record<string, string | number | boolean> = {};
  for (const item of received) {
    const option = declared.find(({ name }) => name === item.name);
    if (!option || item.type !== TYPES[option.type] || !isValid(item.value, option)) return null;
    values[option.name] = item.value;
  }
  const missing = declared.some((option) => option.required === true && !Object.hasOwn(values, option.name));
  return missing ? null : values;
}

/** While the member types: what is still incomplete or wrong is left out, and the focused option is required. */
export function readPartialOptions(
  declared: readonly CommandOptionDeclaration[],
  received: readonly CommandInteractionOption[],
): { focused: { name: string; value: string }; options: OptionValues } | null {
  const typing = received.find((item) => item.focused === true);
  const option = declared.find(({ name }) => name === typing?.name);
  const value = String(typing?.value ?? '');
  if (!option?.autocomplete || value.length > MAX_STRING) return null;
  const others: Record<string, string | number | boolean> = {};
  for (const item of received) {
    const other = declared.find(({ name }) => name === item.name);
    if (item === typing || !other || item.type !== TYPES[other.type]) continue;
    if (isValid(item.value, other)) others[other.name] = item.value;
  }
  return { focused: { name: option.name, value }, options: others };
}

export function readSelected(values: readonly unknown[]): readonly string[] | null {
  const fine =
    values.length <= MAX_SELECTED &&
    values.every((value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_VALUE);
  return fine ? (values as string[]) : null;
}

export function readFields(
  declared: readonly ModalFieldDeclaration[],
  interaction: ModalSubmitInteraction,
): Readonly<Record<string, string>> | null {
  const received = interaction.fields.fields;
  if ([...received.keys()].some((id) => !declared.some((field) => field.id === id))) return null;
  const values: Record<string, string> = {};
  for (const field of declared) {
    const item = received.get(field.id);
    if (item && item.type !== ComponentType.TextInput) return null;
    const value = item && 'value' in item && typeof item.value === 'string' ? item.value : '';
    if (value === '' && field.required !== true) continue;
    if (value === '' || value.length < (field.minLength ?? 0) || value.length > field.maxLength) return null;
    values[field.id] = value;
  }
  return values;
}
