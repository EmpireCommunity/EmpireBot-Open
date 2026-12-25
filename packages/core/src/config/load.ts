import { z } from 'zod';

import type { Secret } from '../secret.js';
import { ConfigError, type ConfigProblem } from './error.js';
import { type Environment, isSet, readSecret, refuseSecrets, type SecretResult } from './secrets.js';
import { readPublicUrl, readWebListener, type WebListener } from './web.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type ProcessName = 'bot' | 'web' | 'migrate';
export type AppProfile = 'production' | 'development';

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

/** What the processes that check permissions for people read. */
export interface StaffSecurity {
  readonly appProfile: AppProfile;
  /** False only in development: every start then says so (docs/contracts/runtime.md). */
  readonly requireStaffTwoFactor: boolean;
}

/** How many sensitive changes of a server are announced one by one in a window before a summary replaces them. */
export interface AlertVolume {
  readonly threshold: number;
  readonly windowMinutes: number;
}

/** Bans and kicks a staff member may make in a server in a window. The host's to set, never a server's. */
export interface PunishmentLimit {
  readonly punishments: number;
  readonly windowMinutes: number;
  /** Automatic bans a server may get in the window, and mutes apart. */
  readonly rules: number;
}

export interface BotConfig extends CommonConfig, StaffSecurity {
  readonly alerts: AlertVolume;
  readonly punishments: PunishmentLimit;
  readonly healthPort: number;
  readonly discordBotToken: Secret;
  readonly pseudonymKey: Secret;
  /** How long a deletion tombstone is kept: longer than the oldest backup that can be restored. */
  readonly tombstoneDays: number;
  /** Ask Discord for the privileged intent MessageContent (docs/contracts/messages.md). */
  readonly messageContent: boolean;
  /** Servers the bot serves; empty means every server (docs/contracts/module.md, "Interaction pipeline"). */
  readonly allowedGuildIds: readonly string[];
  /** Where people verify two-factor; a refusal that asks for it says the address when there is one. */
  readonly publicUrl?: string;
}

export interface WebConfig extends CommonConfig, StaffSecurity, WebListener {
  /** The address browsers use, without a trailing slash. */
  readonly publicUrl: string;
  readonly healthPort: number;
  readonly discordClientSecret: Secret;
  readonly sessionKey: Secret;
}

export interface MigrateConfig extends CommonConfig {
  /** Days between a departure and the purge (docs/contracts/data.md). */
  readonly memberGraceDays: number;
  /** Days a moderation case is kept after closing, and after its member erased their data or left. */
  readonly caseRetentionDays: number;
  readonly caseLinkDays: number;
  /** Days a stored message is kept, from when it was posted. */
  readonly messageLogRetentionDays: number;
}

// The table "Secrets per process" of docs/contracts/runtime.md. The database password is every process's own.
const OWN_SECRETS = {
  bot: ['DISCORD_BOT_TOKEN', 'PSEUDONYM_KEY'],
  web: ['DISCORD_CLIENT_SECRET', 'SESSION_KEY'],
  migrate: [],
} as const satisfies Record<ProcessName, readonly string[]>;

// Long enough that a key is not guessed (docs/contracts/runtime.md, "Configuration").
const LONG_KEYS: ReadonlySet<string> = new Set(['PSEUDONYM_KEY', 'SESSION_KEY']);
const MIN_KEY_LENGTH = 32;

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

function readLongEnough(env: Environment, name: string, filesOnly: boolean): SecretResult {
  const result = readSecret(env, name, filesOnly);
  if (!('secret' in result) || !LONG_KEYS.has(name) || result.secret.reveal().length >= MIN_KEY_LENGTH) return result;
  return { problem: { key: name, reason: `must have at least ${MIN_KEY_LENGTH} characters` } };
}

function readSecrets(env: Environment, names: readonly string[], filesOnly: boolean) {
  const results = names.map((secretName) => [secretName, readLongEnough(env, secretName, filesOnly)] as const);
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

const DEFAULT_CASE_DAYS = 365;

function readDays(env: Environment, key: string, fallback: number) {
  const value = isSet(env, key) ? (env[key] ?? '') : String(fallback);
  const days = /^[0-9]{1,4}$/.test(value) ? Number(value) : 0;
  const reason = `must be a number of days from 1 to ${MAX_GRACE_DAYS}`;
  const problems: ConfigProblem[] = days >= 1 && days <= MAX_GRACE_DAYS ? [] : [{ key, reason }];
  return { days, problems };
}

// Read by migrate alone: it writes it to the database, where bot reads it. At most 30 days, whatever the host.
function readMessageLogDays(env: Environment) {
  const key = 'MESSAGE_LOG_RETENTION_DAYS';
  const value = isSet(env, key) ? (env[key] ?? '') : '7';
  const days = /^[0-9]{1,2}$/.test(value) ? Number(value) : 0;
  const problems: ConfigProblem[] =
    days >= 1 && days <= 30 ? [] : [{ key, reason: 'must be a number of days from 1 to 30' }];
  return { days, problems };
}

// Only migrate reads them: it writes them to the database, where bot can only read them.
function readCaseDays(env: Environment, processName: ProcessName) {
  const of = (key: string) =>
    processName === 'migrate' ? readDays(env, key, DEFAULT_CASE_DAYS) : { days: DEFAULT_CASE_DAYS, problems: [] };
  const retention = of('CASE_RETENTION_DAYS');
  const link = of('CASE_LINK_DAYS');
  return { retention: retention.days, link: link.days, problems: [...retention.problems, ...link.problems] };
}

const DEFAULT_TOMBSTONE_DAYS = 45;

function readTombstoneDays(env: Environment) {
  const key = 'TOMBSTONE_RETENTION_DAYS';
  const value = isSet(env, key) ? (env[key] ?? '') : String(DEFAULT_TOMBSTONE_DAYS);
  const days = /^[0-9]{1,4}$/.test(value) ? Number(value) : 0;
  const reason = `must be a number of days from 1 to ${MAX_GRACE_DAYS}`;
  const problems: ConfigProblem[] = days >= 1 && days <= MAX_GRACE_DAYS ? [] : [{ key, reason }];
  return { days, problems };
}

// The host's to set, never a server's (docs/contracts/jobs.md, "Change alerts").
function readAlertVolume(env: Environment) {
  const problems: ConfigProblem[] = [];
  const read = (key: string) => {
    const value = isSet(env, key) ? (env[key] ?? '') : '10';
    const number = /^[0-9]{1,4}$/.test(value) ? Number(value) : 0;
    if (number < 1 || number > 1440) problems.push({ key, reason: 'must be a number from 1 to 1440' });
    return number;
  };
  const volume = { threshold: read('ALERT_SUMMARY_THRESHOLD'), windowMinutes: read('ALERT_WINDOW_MINUTES') };
  return { volume, problems };
}

/** Automatic bans, and mutes apart, in the window of punishments, when the host sets none. */
export const DEFAULT_AUTOMOD_LIMIT = 10;

// docs/contracts/moderation.md, "Limit and suspension".
function readPunishmentLimit(env: Environment) {
  const problems: ConfigProblem[] = [];
  const read = (key: string, max: number, fallback = 10) => {
    const value = isSet(env, key) ? (env[key] ?? '') : String(fallback);
    const number = /^[0-9]{1,4}$/.test(value) ? Number(value) : 0;
    if (number < 1 || number > max) problems.push({ key, reason: `must be a number from 1 to ${max}` });
    return number;
  };
  const limit = {
    punishments: read('PUNISHMENT_LIMIT', 100),
    windowMinutes: read('PUNISHMENT_WINDOW_MINUTES', 1440),
    rules: read('AUTOMOD_LIMIT', 100, DEFAULT_AUTOMOD_LIMIT),
  };
  return { limit, problems };
}

// Off unless the host says so: the intent is privileged, and with the portal off the gateway refuses the connection.
function readMessageContent(env: Environment) {
  const key = 'MESSAGE_CONTENT_INTENT';
  const value = isSet(env, key) ? (env[key] ?? '') : 'false';
  const problems: ConfigProblem[] =
    value === 'true' || value === 'false' ? [] : [{ key, reason: 'must be true or false' }];
  return { on: value === 'true', problems };
}

// Absent means production and required: a development setting that reaches a server by mistake stops the start.
function readStaffSecurity(env: Environment, filesOnly: boolean) {
  const value = (key: string, fallback: string) => (isSet(env, key) ? (env[key] ?? '') : fallback);
  const appProfile = value('APP_PROFILE', 'production');
  const required = value('REQUIRE_STAFF_TWO_FACTOR', 'true');
  const problems: ConfigProblem[] = [];
  if (appProfile !== 'production' && appProfile !== 'development') {
    problems.push({ key: 'APP_PROFILE', reason: 'must be production or development' });
  }
  const key = 'REQUIRE_STAFF_TWO_FACTOR';
  if (required !== 'true' && required !== 'false') problems.push({ key, reason: 'must be true or false' });
  if (required === 'false' && (appProfile !== 'development' || filesOnly)) {
    problems.push({ key, reason: 'may be false only with APP_PROFILE=development and without SECRETS_FILES_ONLY' });
  }
  const security: StaffSecurity = {
    appProfile: appProfile === 'development' ? 'development' : 'production',
    requireStaffTwoFactor: required !== 'false',
  };
  return { security, problems };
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
  const none = { volume: { threshold: 10, windowMinutes: 10 }, problems: [] };
  const alerts = processName === 'bot' ? readAlertVolume(env) : none;
  const punishments =
    processName === 'bot' ? readPunishmentLimit(env) : { limit: { punishments: 10, windowMinutes: 10, rules: DEFAULT_AUTOMOD_LIMIT }, problems: [] };
  const grace = processName === 'migrate' ? readGraceDays(env) : { days: DEFAULT_GRACE_DAYS, problems: [] };
  const cases = readCaseDays(env, processName);
  const messages = processName === 'migrate' ? readMessageLogDays(env) : { days: 7, problems: [] };
  const tombstones =
    processName === 'bot' ? readTombstoneDays(env) : { days: DEFAULT_TOMBSTONE_DAYS, problems: [] };
  const content = processName === 'bot' ? readMessageContent(env) : { on: false, problems: [] };
  const staff =
    processName === 'migrate'
      ? { security: { appProfile: 'production', requireStaffTwoFactor: true } as const, problems: [] }
      : readStaffSecurity(env, settings.SECRETS_FILES_ONLY === 'true');
  const development = staff.security.appProfile === 'development';
  const address =
    processName === 'migrate'
      ? { url: undefined, problems: [] }
      : readPublicUrl(env, { required: processName === 'web', development });
  const web = processName === 'web' ? readWebListener(env) : undefined;
  const allProblems = [
    problems,
    allowed.problems,
    grace.problems,
    cases.problems,
    messages.problems,
    alerts.problems,
    punishments.problems,
    tombstones.problems,
    content.problems,
    staff.problems,
    address.problems,
    web?.problems ?? [],
    refused,
    read.problems,
  ].flat();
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
  const { security } = staff;
  const extras = {
    allowedGuildIds: allowed.ids,
    memberGraceDays: grace.days,
    caseRetentionDays: cases.retention,
    caseLinkDays: cases.link,
    messageLogRetentionDays: messages.days,
    alerts: alerts.volume,
    punishments: punishments.limit,
    tombstoneDays: tombstones.days,
    messageContent: content.on,
    publicUrl: address.url,
    listener: web?.listener,
  };
  return { common, settings, secret, security, ...extras };
}

// The only place of the project that reads the environment (docs/contracts/runtime.md, "Configuration").

export function loadBotConfig(env: Environment = process.env): BotConfig {
  const loaded = load('bot', env);
  const { common, settings, secret, security, allowedGuildIds, alerts, punishments, tombstoneDays, publicUrl } = loaded;
  const { messageContent } = loaded;
  return {
    messageContent,
    ...(publicUrl !== undefined && { publicUrl }),
    ...common,
    ...security,
    alerts,
    punishments,
    tombstoneDays,
    healthPort: settings.HEALTH_PORT,
    discordBotToken: secret('DISCORD_BOT_TOKEN'),
    pseudonymKey: secret('PSEUDONYM_KEY'),
    allowedGuildIds,
  };
}

export function loadWebConfig(env: Environment = process.env): WebConfig {
  const { common, settings, secret, security, publicUrl, listener } = load('web', env);
  // Both are read for web, or the load above has already refused.
  if (publicUrl === undefined || !listener) throw new ConfigError('web', [{ key: 'PUBLIC_URL', reason: 'is required' }]);
  return {
    ...common,
    ...security,
    ...listener,
    publicUrl,
    healthPort: settings.HEALTH_PORT,
    discordClientSecret: secret('DISCORD_CLIENT_SECRET'),
    sessionKey: secret('SESSION_KEY'),
  };
}

export function loadMigrateConfig(env: Environment = process.env): MigrateConfig {
  const loaded = load('migrate', env);
  const { common, memberGraceDays, caseRetentionDays, caseLinkDays, messageLogRetentionDays } = loaded;
  return { ...common, memberGraceDays, caseRetentionDays, caseLinkDays, messageLogRetentionDays };
}
