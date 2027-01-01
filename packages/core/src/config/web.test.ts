import { describe, expect, it } from 'vitest';

import { ConfigError } from './error.js';
import { loadBotConfig, loadWebConfig } from './load.js';

const database = {
  DATABASE_HOST: 'db',
  DATABASE_NAME: 'empirebot',
  DATABASE_USER: 'empirebot_web',
  DATABASE_PASSWORD: 'synthetic-db-password',
};
const web = {
  ...database,
  DISCORD_CLIENT_SECRET: 'synthetic-client',
  SESSION_KEY: 'synthetic-session'.padEnd(32, '-'),
  DISCORD_CLIENT_ID: '100000000000000001',
  PUBLIC_URL: 'https://staff.example.com',
};
const bot = { ...database, DISCORD_BOT_TOKEN: 'synthetic-token', PSEUDONYM_KEY: 'synthetic-pseudonym'.padEnd(32, '-') };
const development = { APP_PROFILE: 'development' };

// The names of the keys refused, never their values.
function refused(load: () => unknown): string[] {
  try {
    load();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.problems.map(({ key }) => key).sort();
  }
  return [];
}

describe('the configuration of web', () => {
  it('listens on this machine only, with no trusted proxy and no edge check, unless told', () => {
    const loaded = loadWebConfig(web);

    expect(loaded).toMatchObject({
      publicUrl: 'https://staff.example.com',
      discordClientId: '100000000000000001',
      host: '127.0.0.1',
      port: 8080,
      discordRevokeTokens: true,
    });
    expect(loaded).not.toHaveProperty('proxyTrust');
    expect(loaded).not.toHaveProperty('edgeAccess');
  });

  it('reads the listener, the trusted proxies and the edge check', () => {
    const loaded = loadWebConfig({
      ...web,
      WEB_HOST: '0.0.0.0',
      WEB_PORT: '9443',
      TRUSTED_PROXIES: '10.0.0.1, 192.168.0.0/16,fd00::/8,::1',
      CLIENT_ADDRESS_HEADER: 'X-Forwarded-For',
      ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      ACCESS_AUDIENCE: 'f00d',
    });

    expect(loaded).toMatchObject({ host: '0.0.0.0', port: 9443 });
    expect(loaded.proxyTrust).toEqual({
      header: 'x-forwarded-for',
      proxies: [
        { address: '10.0.0.1', prefix: 32, family: 'ipv4' },
        { address: '192.168.0.0', prefix: 16, family: 'ipv4' },
        { address: 'fd00::', prefix: 8, family: 'ipv6' },
        { address: '::1', prefix: 128, family: 'ipv6' },
      ],
    });
    expect(loaded.edgeAccess).toEqual({ teamDomain: 'team.cloudflareaccess.com', audience: 'f00d' });
  });

  it.each([
    ['true', true],
    ['false', false],
    ['', true],
  ])('reads DISCORD_REVOKE_TOKENS "%s"', (DISCORD_REVOKE_TOKENS, expected) => {
    expect(loadWebConfig({ ...web, DISCORD_REVOKE_TOKENS }).discordRevokeTokens).toBe(expected);
  });

  it.each([['PUBLIC_URL'], ['DISCORD_CLIENT_ID'], ['DISCORD_CLIENT_SECRET'], ['SESSION_KEY']])('requires %s', (key) => {
    const env = Object.fromEntries(Object.entries(web).filter(([name]) => name !== key));

    // A secret is named by its file key when neither form is there.
    expect(refused(() => loadWebConfig(env))).toEqual([expect.stringMatching(new RegExp(`^${key}`))]);
  });

  it.each([
    'http://staff.example.com',
    'http://localhost:8080',
    'https://staff.example.com/',
    'https://staff.example.com/staff/',
    'https://staff.example.com?a=1',
    'https://staff.example.com#',
    'https://user@staff.example.com',
    'https://staff.example.com/a/../b',
    'https://staff.example.com/:name',
    'HTTPS://staff.example.com',
    'staff.example.com',
    'javascript:alert(1)',
  ])('refuses PUBLIC_URL %s, in web and in bot', (PUBLIC_URL) => {
    expect(refused(() => loadWebConfig({ ...web, PUBLIC_URL }))).toEqual(['PUBLIC_URL']);
    expect(refused(() => loadBotConfig({ ...bot, PUBLIC_URL }))).toEqual(['PUBLIC_URL']);
  });

  it.each(['https://staff.example.com:8443/staff/panel', 'http://localhost:8080', 'http://127.0.0.1'])(
    'accepts PUBLIC_URL %s in development',
    (PUBLIC_URL) => {
      expect(loadWebConfig({ ...web, ...development, PUBLIC_URL }).publicUrl).toBe(PUBLIC_URL);
    },
  );

  it('accepts no plain http address of another host, even in development', () => {
    const env = { ...web, ...development, PUBLIC_URL: 'http://staff.example.com' };

    expect(refused(() => loadWebConfig(env))).toEqual(['PUBLIC_URL']);
  });

  it.each([
    ['DISCORD_CLIENT_ID', { DISCORD_CLIENT_ID: 'not-an-id' }],
    ['DISCORD_REVOKE_TOKENS', { DISCORD_REVOKE_TOKENS: 'no' }],
    ['DISCORD_REVOKE_TOKENS', { DISCORD_REVOKE_TOKENS: 'FALSE' }],
    ['WEB_HOST', { WEB_HOST: ' ' }],
    ['WEB_PORT', { WEB_PORT: '70000' }],
    ['CLIENT_ADDRESS_HEADER', { TRUSTED_PROXIES: '10.0.0.1' }],
    ['TRUSTED_PROXIES', { CLIENT_ADDRESS_HEADER: 'x-real-ip' }],
    ['TRUSTED_PROXIES', { TRUSTED_PROXIES: '10.0.0.0/33', CLIENT_ADDRESS_HEADER: 'x-real-ip' }],
    ['TRUSTED_PROXIES', { TRUSTED_PROXIES: 'proxy.local', CLIENT_ADDRESS_HEADER: 'x-real-ip' }],
    ['TRUSTED_PROXIES', { TRUSTED_PROXIES: '10.0.0.1,', CLIENT_ADDRESS_HEADER: 'x-real-ip' }],
    ['TRUSTED_PROXIES', { TRUSTED_PROXIES: '10.0.0.1, 0.0.0.0/0', CLIENT_ADDRESS_HEADER: 'x-real-ip' }],
    ['TRUSTED_PROXIES', { TRUSTED_PROXIES: '::/0', CLIENT_ADDRESS_HEADER: 'x-real-ip' }],
    ['CLIENT_ADDRESS_HEADER', { TRUSTED_PROXIES: '10.0.0.1', CLIENT_ADDRESS_HEADER: 'x real' }],
    ['ACCESS_AUDIENCE', { ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com' }],
    ['ACCESS_TEAM_DOMAIN', { ACCESS_AUDIENCE: 'f00d' }],
    ['ACCESS_TEAM_DOMAIN', { ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com', ACCESS_AUDIENCE: 'f00d' }],
    ['ACCESS_TEAM_DOMAIN', { ACCESS_TEAM_DOMAIN: 'team.example.com/x', ACCESS_AUDIENCE: 'f00d' }],
    ['ACCESS_AUDIENCE', { ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ACCESS_AUDIENCE: 'f0 0d' }],
  ])('names %s when it is wrong', (key, env) => {
    expect(refused(() => loadWebConfig({ ...web, ...env }))).toEqual([key]);
  });
});

describe('the address bot reads', () => {
  it('is optional', () => {
    expect(loadBotConfig(bot)).not.toHaveProperty('publicUrl');
    expect(loadBotConfig({ ...bot, PUBLIC_URL: web.PUBLIC_URL }).publicUrl).toBe(web.PUBLIC_URL);
  });
});
