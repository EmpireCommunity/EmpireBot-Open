import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { ConfigError, type Secret } from '@empirecommunity/bot-core';
import type { Translator } from '@empirecommunity/bot-i18n';
import { ApplicationCommandType, DiscordAPIError, REST, Routes } from 'discord.js';

import { buildCommandPayloads, type CommandPayload } from './payloads.js';

/**
 * Registers the commands of the installed modules: a one-shot run of the bot configuration, never done by bot itself.
 * Without --apply it only shows what would change.
 */

export interface DeployTarget {
  /** Null for the global commands. */
  readonly guildId: string | null;
  readonly apply: boolean;
}

export interface CommandDiff {
  readonly created: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

export interface DeployOptions {
  readonly manifests: readonly ModuleManifest[];
  readonly translator: Translator;
  readonly token: Secret;
  readonly allowedGuildIds: readonly string[];
  readonly target: DeployTarget;
  write(line: string): void;
  /** Replaced by tests, which never reach Discord. */
  readonly rest?: Pick<REST, 'get' | 'put'>;
}

const USAGE = 'give exactly one of --guild <server id> or --global, and --apply to change anything';
const SNOWFLAKE = /^[0-9]{17,20}$/;

const usageError = (reason = USAGE) => new ConfigError('command deploy', [{ key: 'arguments', reason }]);

export function parseDeployArguments(args: readonly string[]): DeployTarget {
  const rest = args.filter((argument) => argument !== '--apply');
  const apply = rest.length !== args.length;
  const [scope, id, ...extra] = rest;
  if (scope === '--global' && id === undefined) return { guildId: null, apply };
  if (scope === '--guild' && id !== undefined && SNOWFLAKE.test(id) && extra.length === 0) {
    return { guildId: id, apply };
  }
  throw usageError();
}

// What we send, and so what we compare. Discord adds ids and versions, and omits what is empty or false.
const COMPARED = new Set([
  'type',
  'name',
  'name_localizations',
  'description',
  'description_localizations',
  'options',
  'required',
  'autocomplete',
  'choices',
  'value',
  'min_length',
  'max_length',
  'min_value',
  'max_value',
  'default_member_permissions',
  'contexts',
  'integration_types',
]);

function canonical(value: unknown, fields: ReadonlySet<string> | null): unknown {
  if (value === null || value === false || value === '') return undefined;
  if (Array.isArray(value)) {
    return value.length === 0 ? undefined : value.map((item) => canonical(item, fields));
  }
  if (typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key]) => fields === null || fields.has(key))
    // The keys inside localizations are locales, not fields.
    .map(([key, item]) => [key, canonical(item, key.endsWith('_localizations') ? null : fields)] as const)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

type Command = { readonly type?: number; readonly name: string };

const identity = (command: Command) => `${command.type ?? 1}:${command.name}`;

const label = (command: Command) =>
  command.type === undefined || command.type === ApplicationCommandType.ChatInput
    ? `/${command.name}`
    : `${command.type === ApplicationCommandType.User ? 'user' : 'message'} command "${command.name}"`;

/** A guild registration has no installation contexts, so they are not compared there. */
export function diffCommands(
  local: readonly CommandPayload[],
  remote: readonly Command[],
  scope: 'global' | 'guild',
): CommandDiff {
  const fields =
    scope === 'global'
      ? COMPARED
      : new Set([...COMPARED].filter((field) => field !== 'contexts' && field !== 'integration_types'));
  const shape = (command: Command) => JSON.stringify(canonical(command, fields));
  const there = new Map(remote.map((command) => [identity(command), command]));
  const here = new Set(local.map(identity));
  return {
    created: local.filter((command) => !there.has(identity(command))).map(label),
    changed: local
      .filter((command) => {
        const current = there.get(identity(command));
        return current !== undefined && shape(current) !== shape(command);
      })
      .map(label),
    removed: remote.filter((command) => !here.has(identity(command))).map(label),
  };
}

function report(diff: CommandDiff, write: (line: string) => void): number {
  for (const name of diff.created) write(`+ create ${name}`);
  for (const name of diff.changed) write(`~ change ${name}`);
  for (const name of diff.removed) write(`- remove ${name}`);
  return diff.created.length + diff.changed.length + diff.removed.length;
}

async function deploy(options: DeployOptions, rest: Pick<REST, 'get' | 'put'>): Promise<CommandDiff> {
  const { guildId, apply } = options.target;
  const scope = guildId === null ? 'global' : 'guild';
  const local = buildCommandPayloads(options.manifests, options.translator, scope);
  const { id } = (await rest.get(Routes.currentApplication())) as { id: string };
  const route = guildId === null ? Routes.applicationCommands(id) : Routes.applicationGuildCommands(id, guildId);
  const query = new URLSearchParams({ with_localizations: 'true' });
  const remote = (await rest.get(route, { query })) as Command[];
  // The entry point command of an Activity is not ours: it is sent back as it is, or the overwrite would remove it.
  const entryPoints = remote.filter((command) => command.type === ApplicationCommandType.PrimaryEntryPoint);
  const managed = remote.filter((command) => !entryPoints.includes(command));
  const diff = diffCommands(local, managed, scope);

  options.write(`commands of ${guildId === null ? 'every server (global)' : `server ${guildId}`}:`);
  const changes = report(diff, options.write);
  if (changes === 0) options.write('nothing to change');
  else if (!apply) options.write(`dry run: ${changes} change(s) not sent; run again with --apply`);
  else {
    await rest.put(route, { body: [...local, ...entryPoints] });
    options.write(`applied ${changes} change(s)`);
  }
  return diff;
}

export async function deployCommands(options: DeployOptions): Promise<CommandDiff> {
  const { guildId } = options.target;
  if (guildId !== null && options.allowedGuildIds.length > 0 && !options.allowedGuildIds.includes(guildId)) {
    throw usageError('this server is not in ALLOWED_GUILD_IDS');
  }
  const rest = options.rest ?? new REST({ version: '10' }).setToken(options.token.reveal());
  try {
    return await deploy(options, rest);
  } catch (error) {
    if (!(error instanceof DiscordAPIError)) throw error;
    if (error.status === 401) {
      throw new ConfigError('command deploy', [{ key: 'DISCORD_BOT_TOKEN', reason: 'Discord refused it' }]);
    }
    // Code, status and which fields were wrong. The URL and the request body stay out.
    const raw = error.rawError as { errors?: unknown };
    options.write(`Discord refused: code ${error.code}, status ${error.status}`);
    if (raw.errors !== undefined) options.write(JSON.stringify(raw.errors));
    throw error;
  }
}
