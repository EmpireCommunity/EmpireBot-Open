import { z } from 'zod';

import type { Secret } from '../secret.js';
import { ConfigError, type ConfigProblem } from './error.js';
import { type Environment, isSet, readSecret, refuseSecrets } from './secrets.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type ProcessName = 'bot' | 'web' | 'migrate';

export interface DatabaseSettings {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: Secret;
}

interface CommonConfig {
  readonly logLevel: LogLevel;
  readonly database: DatabaseSettings;
}

export interface BotConfig extends CommonConfig {
  readonly healthPort: number;
  readonly discordBotToken: Secret;
  readonly pseudonymKey: Secret;
  /** Servers the bot serves; empty means every server (docs/contracts/module.md, "Interaction pipeline"). */
  readonly allowedGuildIds: readonly string[];
}

export interface WebConfig extends CommonConfig {
  readonly healthPort: number;
  readonly discordClientSecret: Secret;
  readonly sessionKey: Secret;
}

export interface MigrateConfig extends CommonConfig {
  /** Days between a departure and the purge (docs/contracts/data.md). */
  readonly memberGraceDays: number;
}

// The table "Secrets per process" of docs/contracts/runtime.md. The database password is every process's own.
const OWN_SECRETS = {
  bot: ['DISCORD_BOT_TOKEN', 'PSEUDONYM_KEY'],
  web: ['DISCORD_CLIENT_SECRET', 'SESSION_KEY'],
  migrate: [],
} as const satisfies Record<ProcessName, readonly string[]>;

const DEFAULT_HEALTH_PORT = { bot: 8081, web: 8082 } as const;

const port = (fallback: number) =>
  z
    .string()
    .regex(/^[0-9]{1,5}$/)
    .transform(Number)
    .pipe(z.number().min(1).max(65_535))
    .default(fallback);
const name = z.string().trim().min(1);

// Each field: its schema and what to say when it fails. Zod messages are not relayed: they may quote input.
function settingsSchema(healthPort: number) {
  return {
    DATABASE_HOST: [name, 'is required'],
    DATABASE_PORT: [port(5432), 'must be a port number'],
    DATABASE_NAME: [name, 'is required'],
    DATABASE_USER: [name, 'is required'],
    LOG_LEVEL: [z.enum(LOG_LEVELS).default('info'), `must be one of ${LOG_LEVELS.join(', ')}`],
    HEALTH_PORT: [port(healthPort), 'must be a port number'],
    SECRETS_FILES_ONLY: [z.enum(['true', 'false']).default('false'), 'must be true or false'],
  } as const;
}

type Schema = ReturnType<typeof settingsSchema>;
type Settings = { [K in keyof Schema]: z.output<Schema[K][0]> };

function readSettings(env: Environment, healthPort: number) {
  const problems: ConfigProblem[] = [];
  const entries = Object.entries(settingsSchema(healthPort)).map(([key, [schema, reason]]) => {
    const parsed = schema.safeParse(isSet(env, key) ? env[key] : undefined);
    if (!parsed.success) problems.push({ key, reason });
    return [key, parsed.data];
  });
  // Only used when there are no problems, so every field then holds its parsed type.
  return { settings: Object.fromEntries(entries) as Settings, problems };
}

function readSecrets(env: Environment, names: readonly string[], filesOnly: boolean) {
  const results = names.map((secretName) => [secretName, readSecret(env, secretName, filesOnly)] as const);
  return {
    secrets: new Map(results.flatMap(([key, result]) => ('secret' in result ? [[key, result.secret]] : []))),
    problems: results.flatMap(([, result]) => ('problem' in result ? [result.problem] : [])),
  };
}

// A child process, or anything that later lists the environment, gets none of them. The system still holds what the
// process started with: outside development, secrets come from files (docs/contracts/runtime.md).
function forgetPlainSecrets(env: Environment, names: readonly string[]): void {
  if (env !== process.env) return;
  for (const secretName of names) Reflect.deleteProperty(process.env, secretName);
}

const SNOWFLAKE = /^[0-9]{17,20}$/;

// A wrong entry stops the start: guessing would make the bot leave servers it was meant to serve.
function readAllowedGuilds(env: Environment) {
  const key = 'ALLOWED_GUILD_IDS';
  const ids = isSet(env, key) ? (env[key] ?? '').split(',').map((id) => id.trim()) : [];
  const problems: ConfigProblem[] = ids.every((id) => SNOWFLAKE.test(id))
    ? []
    : [{ key, reason: 'must be server ids separated by commas' }];
  return { ids, problems };
}

const DEFAULT_GRACE_DAYS = 30;
const MAX_GRACE_DAYS = 3650;

// At least a day: the grace is the time there is to notice a departure that should not have happened.
function readGraceDays(env: Environment) {
  const key = 'MEMBER_GRACE_DAYS';
  const value = isSet(env, key) ? (env[key] ?? '') : String(DEFAULT_GRACE_DAYS);
  const days = /^[0-9]{1,4}$/.test(value) ? Number(value) : 0;
  const reason = `must be a number of days from 1 to ${MAX_GRACE_DAYS}`;
  const problems: ConfigProblem[] = days >= 1 && days <= MAX_GRACE_DAYS ? [] : [{ key, reason }];
  return { days, problems };
}

function load(processName: ProcessName, env: Environment) {
  const { settings, problems } = readSettings(env, processName === 'web' ? DEFAULT_HEALTH_PORT.web : DEFAULT_HEALTH_PORT.bot);
  const own: readonly string[] = ['DATABASE_PASSWORD', ...OWN_SECRETS[processName]];
  const forbidden = Object.values(OWN_SECRETS)
    .flat()
    .filter((secretName) => !own.includes(secretName));
  const refused = refuseSecrets(env, forbidden);
  const read = readSecrets(env, own, settings.SECRETS_FILES_ONLY === 'true');
  const allowed = processName === 'bot' ? readAllowedGuilds(env) : { ids: [], problems: [] };
  const grace = processName === 'migrate' ? readGraceDays(env) : { days: DEFAULT_GRACE_DAYS, problems: [] };
  const allProblems = [...problems, ...allowed.problems, ...grace.problems, ...refused, ...read.problems];
  if (allProblems.length > 0) throw new ConfigError(processName, allProblems);
  forgetPlainSecrets(env, own);
  const secret = (key: string): Secret => {
    const value = read.secrets.get(key);
    if (value === undefined) throw new ConfigError(processName, [{ key, reason: 'is missing' }]);
    return value;
  };
  const common: CommonConfig = {
    logLevel: settings.LOG_LEVEL,
    database: {
      host: settings.DATABASE_HOST,
      port: settings.DATABASE_PORT,
      database: settings.DATABASE_NAME,
      user: settings.DATABASE_USER,
      password: secret('DATABASE_PASSWORD'),
    },
  };
  return { common, settings, secret, allowedGuildIds: allowed.ids, memberGraceDays: grace.days };
}

// The only place of the project that reads the environment (docs/contracts/runtime.md, "Configuration").

export function loadBotConfig(env: Environment = process.env): BotConfig {
  const { common, settings, secret, allowedGuildIds } = load('bot', env);
  return {
    ...common,
    healthPort: settings.HEALTH_PORT,
    discordBotToken: secret('DISCORD_BOT_TOKEN'),
    pseudonymKey: secret('PSEUDONYM_KEY'),
    allowedGuildIds,
  };
}

export function loadWebConfig(env: Environment = process.env): WebConfig {
  const { common, settings, secret } = load('web', env);
  return {
    ...common,
    healthPort: settings.HEALTH_PORT,
    discordClientSecret: secret('DISCORD_CLIENT_SECRET'),
    sessionKey: secret('SESSION_KEY'),
  };
}

export function loadMigrateConfig(env: Environment = process.env): MigrateConfig {
  const { common, memberGraceDays } = load('migrate', env);
  return { ...common, memberGraceDays };
}
