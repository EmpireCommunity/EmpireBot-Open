import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { ConfigError } from './error.js';
import { loadBotConfig, loadMigrateConfig, loadWebConfig } from './load.js';

const folder = mkdtempSync(path.join(tmpdir(), 'config-test-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function secretFile(name: string, content: string): string {
  const file = path.join(folder, name);
  writeFileSync(file, content);
  return file;
}

const database = {
  DATABASE_HOST: 'db',
  DATABASE_NAME: 'empirebot',
  DATABASE_USER: 'empirebot_bot',
  DATABASE_PASSWORD: 'synthetic-db-password',
};
const bot = { ...database, DISCORD_BOT_TOKEN: 'synthetic-token', PSEUDONYM_KEY: 'synthetic-pseudonym'.padEnd(32, '-') };
const web = {
  ...database,
  DISCORD_CLIENT_SECRET: 'synthetic-client',
  SESSION_KEY: 'synthetic-session'.padEnd(32, '-'),
  DISCORD_CLIENT_ID: '100000000000000001',
  PUBLIC_URL: 'https://staff.example.com',
};
const values = [...Object.values(bot), ...Object.values(web)].filter((value) => value.startsWith('synthetic'));

function without(env: Record<string, string>, name: string): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key !== name));
}

function failure(load: () => unknown): ConfigError {
  try {
    load();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('expected a configuration error');
}

const keys = (error: ConfigError) => error.problems.map(({ key }) => key).sort();

describe('configuration', () => {
  it('loads each process with defaults and only its own secrets', () => {
    const loaded = loadBotConfig(bot);

    expect(loaded).toMatchObject({ logLevel: 'info', healthPort: 8081, database: { host: 'db', port: 5432 } });
    expect(loaded.discordBotToken.reveal()).toBe('synthetic-token');
    expect(loaded).not.toHaveProperty('sessionKey');
    expect(loadWebConfig(web).healthPort).toBe(8082);
    expect(Object.keys(loadMigrateConfig(database)).sort()).toEqual([
      'caseLinkDays',
      'caseRetentionDays',
      'database',
      'logLevel',
      'memberGraceDays',
      'messageLogRetentionDays',
    ]);
  });

  it('reads a secret from its file, without the line ends at the end and with nothing else removed', () => {
    const rest = without(bot, 'DISCORD_BOT_TOKEN');
    // A no-break space is part of the value, as it is for the shell script that creates the database roles.
    const value = 'from file ';

    const loaded = loadBotConfig({ ...rest, DISCORD_BOT_TOKEN_FILE: secretFile('token', `${value}\n\n`) });

    expect(loaded.discordBotToken.reveal()).toBe(value);
  });

  it.each([
    ['a space before', ' value', 'space'],
    ['a space after', 'value \n', 'space'],
    ['a tab', '\tvalue', 'control'],
    ['a Windows line end', 'value\r\n', 'control'],
    ['a NUL byte', 'va\u0000lue', 'control'],
    ['a delete character', 'value\u007f', 'control'],
  ])('refuses %s in a file and in a variable, as the role script does', (_, raw, reason) => {
    const rest = without(database, 'DATABASE_PASSWORD');
    const fromFile = failure(() => loadMigrateConfig({ ...rest, DATABASE_PASSWORD_FILE: secretFile('odd', raw) }));

    expect(fromFile.message).toContain(reason);
    // A NUL byte cannot be in a variable of a real environment, but the rule is the same.
    expect(failure(() => loadMigrateConfig({ ...rest, DATABASE_PASSWORD: raw })).message).toContain(reason);
  });

  it('reads non-default ports and log level', () => {
    const loaded = loadBotConfig({ ...bot, DATABASE_PORT: '6543', HEALTH_PORT: '9000', LOG_LEVEL: 'debug' });

    expect(loaded).toMatchObject({ logLevel: 'debug', healthPort: 9000, database: { port: 6543 } });
  });

  it.each(['1', '65535'])('accepts port %s', (value) => {
    const loaded = loadWebConfig({ ...web, DATABASE_PORT: value, HEALTH_PORT: value });

    expect([loaded.database.port, loaded.healthPort]).toEqual([Number(value), Number(value)]);
  });

  it.each(['0', '65536', '-1', '80.5', '0x50'])('refuses port %s', (value) => {
    const error = failure(() => loadWebConfig({ ...web, DATABASE_PORT: value, HEALTH_PORT: value }));

    expect(keys(error)).toEqual(['DATABASE_PORT', 'HEALTH_PORT']);
  });

  it('removes the plain secret variables from the environment of the process once loaded', () => {
    for (const [name, value] of Object.entries(bot)) vi.stubEnv(name, value);
    try {
      const loaded = loadBotConfig();

      expect(loaded.discordBotToken.reveal()).toBe('synthetic-token');
      for (const name of ['DATABASE_PASSWORD', 'DISCORD_BOT_TOKEN', 'PSEUDONYM_KEY']) {
        expect(process.env).not.toHaveProperty(name);
      }
      expect(process.env['DATABASE_HOST']).toBe('db');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('names every missing key at once', () => {
    expect(keys(failure(() => loadBotConfig({})))).toEqual([
      'DATABASE_HOST',
      'DATABASE_NAME',
      'DATABASE_PASSWORD_FILE',
      'DATABASE_USER',
      'DISCORD_BOT_TOKEN_FILE',
      'PSEUDONYM_KEY_FILE',
    ]);
  });

  it.each([
    [undefined, 30],
    ['', 30],
    ['1', 1],
    ['3650', 3650],
  ])('reads the grace of departures: %s', (value, days) => {
    expect(loadMigrateConfig({ ...database, MEMBER_GRACE_DAYS: value }).memberGraceDays).toBe(days);
  });

  it.each(['0', '-1', '1.5', '30d', '3651', '1e3'])('refuses a grace of %s days', (value) => {
    const refused = failure(() => loadMigrateConfig({ ...database, MEMBER_GRACE_DAYS: value }));

    expect(keys(refused)).toEqual(['MEMBER_GRACE_DAYS']);
  });

  it('gives bot a limit of 10 punishments in 10 minutes, or what the host sets within its range', () => {
    expect(loadBotConfig(bot).punishments).toEqual({ punishments: 10, windowMinutes: 10, rules: 10 });
    const set = { ...bot, PUNISHMENT_LIMIT: '100', PUNISHMENT_WINDOW_MINUTES: '1440' };
    expect(loadBotConfig(set).punishments).toEqual({ punishments: 100, windowMinutes: 1440, rules: 10 });
    for (const [key, value] of [
      ['PUNISHMENT_LIMIT', '0'],
      ['PUNISHMENT_LIMIT', '101'],
      ['PUNISHMENT_WINDOW_MINUTES', '1441'],
      ['AUTOMOD_LIMIT', '101'],
    ] as const) {
      expect(keys(failure(() => loadBotConfig({ ...bot, [key]: value })))).toEqual([key]);
    }
  });

  it.each(['CASE_RETENTION_DAYS', 'CASE_LINK_DAYS'])('reads %s, a year when unset, from 1 to 3650 days', (key) => {
    const field = key === 'CASE_RETENTION_DAYS' ? 'caseRetentionDays' : 'caseLinkDays';

    expect(loadMigrateConfig(database)[field]).toBe(365);
    expect(loadMigrateConfig({ ...database, [key]: '3650' })[field]).toBe(3650);
    for (const value of ['0', '3651', '1y']) {
      expect(keys(failure(() => loadMigrateConfig({ ...database, [key]: value })))).toEqual([key]);
    }
  });

  it.each([
    [{}, { threshold: 10, windowMinutes: 10 }],
    [{ ALERT_SUMMARY_THRESHOLD: '1', ALERT_WINDOW_MINUTES: '1440' }, { threshold: 1, windowMinutes: 1440 }],
  ])('reads the volume of change alerts: %o', (env, alerts) => {
    expect(loadBotConfig({ ...bot, ...env }).alerts).toEqual(alerts);
  });

  it.each(['0', '1441', '-1', '10m'])('refuses a volume of change alerts of %s', (value) => {
    const refused = failure(() =>
      loadBotConfig({ ...bot, ALERT_SUMMARY_THRESHOLD: value, ALERT_WINDOW_MINUTES: value }),
    );

    expect(keys(refused)).toEqual(['ALERT_SUMMARY_THRESHOLD', 'ALERT_WINDOW_MINUTES']);
  });

  it('treats an empty variable as not set', () => {
    expect(keys(failure(() => loadMigrateConfig({ ...database, DATABASE_HOST: '' })))).toEqual(['DATABASE_HOST']);
  });

  it.each([
    ['PSEUDONYM_KEY', () => loadBotConfig({ ...bot, PSEUDONYM_KEY: 'k'.repeat(31) })],
    ['SESSION_KEY', () => loadWebConfig({ ...web, SESSION_KEY: 'k'.repeat(31) })],
  ])('refuses a %s shorter than 32 characters', (key, load) => {
    expect(keys(failure(load))).toEqual([key]);
  });

  it.each([
    [undefined, 45],
    ['1', 1],
    ['400', 400],
  ])('reads how long tombstones are kept: %s', (value, days) => {
    expect(loadBotConfig({ ...bot, TOMBSTONE_RETENTION_DAYS: value }).tombstoneDays).toBe(days);
  });

  it.each([
    [undefined, false],
    ['false', false],
    ['true', true],
  ])('asks for message content only when the host says so: %s', (value, expected) => {
    expect(loadBotConfig({ ...bot, MESSAGE_CONTENT_INTENT: value }).messageContent).toBe(expected);
  });

  it('refuses anything else as the message content key', () => {
    const refused = failure(() => loadBotConfig({ ...bot, MESSAGE_CONTENT_INTENT: 'yes' }));

    expect(keys(refused)).toEqual(['MESSAGE_CONTENT_INTENT']);
  });

  it.each([
    [undefined, 7],
    ['1', 1],
    ['30', 30],
  ])('reads how long messages are kept: %s', (value, days) => {
    const loaded = loadMigrateConfig({ ...database, MESSAGE_LOG_RETENTION_DAYS: value });

    expect(loaded.messageLogRetentionDays).toBe(days);
  });

  it.each(['0', '31', '7d', '-1'])('refuses a message retention of %s days', (value) => {
    const refused = failure(() => loadMigrateConfig({ ...database, MESSAGE_LOG_RETENTION_DAYS: value }));

    expect(keys(refused)).toEqual(['MESSAGE_LOG_RETENTION_DAYS']);
  });

  it.each(['0', '-1', '45d', '3651'])('refuses a tombstone retention of %s days', (value) => {
    const refused = failure(() => loadBotConfig({ ...bot, TOMBSTONE_RETENTION_DAYS: value }));

    expect(keys(refused)).toEqual(['TOMBSTONE_RETENTION_DAYS']);
  });

  it('refuses a secret given both ways', () => {
    const env = { ...bot, PSEUDONYM_KEY_FILE: secretFile('key', 'from-file') };

    expect(keys(failure(() => loadBotConfig(env)))).toEqual(['PSEUDONYM_KEY']);
  });

  it('refuses a secret in a variable when only files are accepted', () => {
    const error = failure(() => loadMigrateConfig({ ...database, SECRETS_FILES_ONLY: 'true' }));

    expect(keys(error)).toEqual(['DATABASE_PASSWORD']);
  });

  it.each([
    ['a file that does not exist', () => path.join(folder, 'absent'), 'ENOENT'],
    ['an empty file', () => secretFile('empty', '\n'), 'empty'],
    ['a file with two lines', () => secretFile('two', 'one\ntwo'), 'single line'],
    ['a file far too large', () => secretFile('large', 'x'.repeat(9000)), 'too large'],
    ['a folder', () => folder, 'regular file'],
  ])('refuses %s without showing the path', (_, file, reason) => {
    const rest = without(database, 'DATABASE_PASSWORD');
    const target = file();

    const error = failure(() => loadMigrateConfig({ ...rest, DATABASE_PASSWORD_FILE: target }));

    expect(keys(error)).toEqual(['DATABASE_PASSWORD_FILE']);
    expect(error.message).toContain(reason);
    expect(error.message).not.toContain(target);
  });

  it.each([
    ['web', () => loadWebConfig({ ...web, DISCORD_BOT_TOKEN: 'synthetic-token' }), 'DISCORD_BOT_TOKEN'],
    ['web', () => loadWebConfig({ ...web, PSEUDONYM_KEY_FILE: '/x' }), 'PSEUDONYM_KEY_FILE'],
    ['bot', () => loadBotConfig({ ...bot, SESSION_KEY: 'synthetic-session'.padEnd(32, '-') }), 'SESSION_KEY'],
    ['bot', () => loadBotConfig({ ...bot, DISCORD_CLIENT_SECRET_FILE: '/x' }), 'DISCORD_CLIENT_SECRET_FILE'],
    ['migrate', () => loadMigrateConfig({ ...database, DISCORD_BOT_TOKEN_FILE: '/x' }), 'DISCORD_BOT_TOKEN_FILE'],
  ])('stops %s when it is given a secret it must never have (%#)', (_, load, key) => {
    expect(keys(failure(load))).toEqual([key]);
  });

  it('never puts a value in the message of an error', () => {
    const env = {
      ...bot,
      DATABASE_PORT: 'synthetic-port',
      LOG_LEVEL: 'synthetic-level',
      SECRETS_FILES_ONLY: 'synthetic-flag',
      SESSION_KEY: 'synthetic-session',
    };

    const error = failure(() => loadBotConfig(env));

    expect(keys(error)).toEqual(['DATABASE_PORT', 'LOG_LEVEL', 'SECRETS_FILES_ONLY', 'SESSION_KEY']);
    for (const value of [...values, 'synthetic-port', 'synthetic-level', 'synthetic-flag']) {
      expect(error.message).not.toContain(value);
    }
  });

  it('shows no secret when the configuration is printed or serialized', () => {
    const loaded = loadBotConfig(bot);

    const printed = `${inspect(loaded, { depth: 5 })} ${JSON.stringify(loaded)} ${String(loaded.discordBotToken)}`;

    expect(printed).toContain('[redacted]');
    for (const value of values) expect(printed).not.toContain(value);
  });
});

describe('allow list of servers', () => {
  const first = '100000000000000001';
  const second = '100000000000000002';

  it.each<[string | undefined, string[]]>([
    [undefined, []],
    ['', []],
    [first, [first]],
    [` ${first} , ${second} `, [first, second]],
  ])('reads %j', (value, allowed) => {
    const env = value === undefined ? bot : { ...bot, ALLOWED_GUILD_IDS: value };

    expect(loadBotConfig(env).allowedGuildIds).toEqual(allowed);
  });

  // A wrong entry must never shrink the list: the bot would leave a server it was meant to serve.
  it.each(['my-server', `${first},`, `${first};${second}`, '123'])('stops the start on %j', (value) => {
    const error = failure(() => loadBotConfig({ ...bot, ALLOWED_GUILD_IDS: value }));

    expect(keys(error)).toEqual(['ALLOWED_GUILD_IDS']);
    expect(error.message).not.toContain(value);
  });
});

describe('two-factor verification of staff', () => {
  it.each([
    ['the bot', loadBotConfig, bot],
    ['the panel', loadWebConfig, web],
  ] as const)('is required of %s unless development says otherwise', (_, load, env) => {
    expect(load(env)).toMatchObject({ appProfile: 'production', requireStaffTwoFactor: true });
    expect(load({ ...env, APP_PROFILE: 'development' })).toMatchObject({ requireStaffTwoFactor: true });
    expect(load({ ...env, APP_PROFILE: 'development', REQUIRE_STAFF_TWO_FACTOR: 'false' })).toMatchObject({
      appProfile: 'development',
      requireStaffTwoFactor: false,
    });
  });

  it.each<[string, Record<string, string>, string]>([
    ['without a profile', { REQUIRE_STAFF_TWO_FACTOR: 'false' }, 'REQUIRE_STAFF_TWO_FACTOR'],
    ['in production', { APP_PROFILE: 'production', REQUIRE_STAFF_TWO_FACTOR: 'false' }, 'REQUIRE_STAFF_TWO_FACTOR'],
    [
      'where secrets come from files only',
      { APP_PROFILE: 'development', REQUIRE_STAFF_TWO_FACTOR: 'false', SECRETS_FILES_ONLY: 'true' },
      'REQUIRE_STAFF_TWO_FACTOR',
    ],
    ['with a value that is neither', { REQUIRE_STAFF_TWO_FACTOR: 'no' }, 'REQUIRE_STAFF_TWO_FACTOR'],
    ['with a profile that is neither', { APP_PROFILE: 'dev' }, 'APP_PROFILE'],
  ])('cannot be turned off %s', (_, extra, key) => {
    const error = failure(() => loadBotConfig({ ...bot, ...extra }));

    expect(keys(error)).toContain(key);
  });
});
