import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';

import { afterAll, describe, expect, it } from 'vitest';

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
const bot = { ...database, DISCORD_BOT_TOKEN: 'synthetic-token', PSEUDONYM_KEY: 'synthetic-pseudonym' };
const web = { ...database, DISCORD_CLIENT_SECRET: 'synthetic-client', SESSION_KEY: 'synthetic-session' };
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
    expect(Object.keys(loadMigrateConfig(database)).sort()).toEqual(['database', 'logLevel']);
  });

  it('reads a secret from its file and trims it', () => {
    const rest = without(bot, 'DISCORD_BOT_TOKEN');

    const loaded = loadBotConfig({ ...rest, DISCORD_BOT_TOKEN_FILE: secretFile('token', '  from-file \r\n') });

    expect(loaded.discordBotToken.reveal()).toBe('from-file');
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

  it('treats an empty variable as not set', () => {
    expect(keys(failure(() => loadMigrateConfig({ ...database, DATABASE_HOST: '' })))).toEqual(['DATABASE_HOST']);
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
    ['bot', () => loadBotConfig({ ...bot, SESSION_KEY: 'synthetic-session' }), 'SESSION_KEY'],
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
