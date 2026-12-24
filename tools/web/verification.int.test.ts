// The verification page end to end: the real client of Discord against a fake Discord, and a real database with the
// rights of web. No test reaches Discord.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { NO_MEMBER_DATA, type ModuleManifest } from '../../packages/contracts/src/index.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { Secret } from '../../packages/core/src/secret.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { readCatalogs, sharedCatalogDirectory } from '../../packages/i18n/src/index.js';
import { createWebApp, redirectUriOf, type WebAppOptions } from '../../packages/web/src/app.js';
import { createDiscordLogin } from '../../packages/web/src/discord.js';

const GUILD = '1';
const ROLE = '5';
const USER = '200000000000000002';
const PUBLIC_URL = 'https://staff.example.com';
const CLIENT_SECRET = 'synthetic-client-secret';
const SESSION_KEY = 'synthetic-session-key'.padEnd(32, '-');
const ACCESS = 'synthetic-access-token';

const lab: ModuleManifest = {
  id: 'lab',
  data: NO_MEMBER_DATA,
  capabilities: [{ key: 'lab.manage', sensitive: true }],
};

/** What the fake Discord answers next; each test changes what it needs. */
const discordSays = {
  token: () => json({ access_token: ACCESS, token_type: 'Bearer', scope: 'identify' }),
  user: () => json({ id: USER, mfa_enabled: true }),
  revoke: () => json({}),
};
const usual = { ...discordSays };
const calls: { path: string; body: URLSearchParams }[] = [];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fakeFetch = (async (url: string, init: RequestInit) => {
  const path = new URL(url).pathname.replace('/api/v10', '');
  calls.push({ path, body: new URLSearchParams((init.body as string | undefined) ?? '') });
  if (path === '/oauth2/token') return discordSays.token();
  if (path === '/users/@me') return discordSays.user();
  return discordSays.revoke();
}) as typeof fetch;
const paths = () => calls.map(({ path }) => path);

const lines: string[] = [];
let database: TestDatabase;
let now = Date.parse('2026-06-01T12:00:00Z');
const apps: ReturnType<typeof createWebApp>[] = [];

function webApp(overrides: Partial<WebAppOptions> = {}, publicUrl = PUBLIC_URL) {
  const app = createWebApp({
    modules: [{ manifest: lab }],
    catalogs: readCatalogs([sharedCatalogDirectory]),
    config: {
      publicUrl,
      discordClientId: '100000000000000001',
      // The class of the source and of the built package are one at run time.
      sessionKey: new Secret(SESSION_KEY) as unknown as WebAppOptions['config']['sessionKey'],
    },
    pool: database.pool('empirebot_web'),
    logger: silentLogger(lines),
    discord: createDiscordLogin({
      clientId: '100000000000000001',
      clientSecret: new Secret(CLIENT_SECRET) as unknown as WebAppOptions['config']['sessionKey'],
      redirectUri: redirectUriOf(publicUrl),
      fetch: fakeFetch,
    }),
    clock: () => now,
    ...overrides,
  });
  apps.push(app);
  return app;
}

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
});
afterAll(async () => {
  for (const app of apps) await app.close();
  await database.drop();
});

const query = async (sql: string, values: unknown[] = []) =>
  (await database.pool('postgres').query(sql, values)).rows as Record<string, unknown>[];
const records = () => query('SELECT user_id FROM empirebot.staff_verification');
const recorded = [{ user_id: USER }];
const record = () => query('INSERT INTO empirebot.staff_verification VALUES ($1, now())', [USER]);

beforeEach(async () => {
  Object.assign(discordSays, usual);
  calls.length = 0;
  lines.length = 0;
  for (const table of ['permission_grant', 'member', 'guild_sync', 'guild_role', 'staff_verification', 'guild']) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', 90)`, [GUILD]);
  await query(
    `INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at) VALUES ($1, 'fresh', now(), now())`,
    [GUILD],
  );
  await query(`INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions) VALUES ($1, $2, 'r', 1, 0)`, [
    GUILD,
    ROLE,
  ]);
  await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [GUILD, USER]);
  await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, $3)', [GUILD, USER, ROLE]);
  await query(`INSERT INTO empirebot.permission_grant VALUES ($1, $2, 'lab.manage', 'allow')`, [GUILD, ROLE]);
});

const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers['set-cookie']).split(';')[0] ?? '';

/** A visit to /auth/login: the cookie the browser keeps and what Discord is sent. */
async function start(app = webApp(), prefix = '') {
  const response = await app.inject({ url: `${prefix}/auth/login` });
  const authorize = new URL(String(response.headers['location']));
  return { response, authorize, cookie: cookieOf(response), state: authorize.searchParams.get('state') ?? '' };
}

type Started = Awaited<ReturnType<typeof start>>;

const callbackUrl = (state: string, extra: Record<string, string> = {}) =>
  `/auth/callback?${new URLSearchParams({ code: 'synthetic-code', state, iss: 'https://discord.com', ...extra })}`;

const callback = (app: ReturnType<typeof webApp>, { cookie, state }: Started, url = callbackUrl(state)) =>
  app.inject({ url, headers: { cookie } });

/** The whole sign-in, as a browser makes it. */
async function signIn(app = webApp(), headers: Record<string, string> = {}) {
  const started = await start(app);
  return app.inject({ url: callbackUrl(started.state), headers: { cookie: started.cookie, ...headers } });
}

const authorize = () =>
  createAuthorizer({
    pool: database.pool('empirebot_bot'),
    manifests: [coreManifest, lab],
    requireTwoFactor: true,
    botUserId: () => undefined,
    logger: silentLogger(),
  }).authorize({ actor: { kind: 'panel', userId: USER }, guildId: GUILD, capability: 'lab.manage' });

const intro = 'Confirm that your Discord account uses two-factor authentication';

describe('the page', () => {
  it('says what it is for and links to the sign-in, in the language asked for', async () => {
    const app = webApp();

    const english = await app.inject({ url: '/' });
    const portuguese = await app.inject({ url: '/', headers: { 'accept-language': 'pt-BR' } });

    expect(english.statusCode).toBe(200);
    expect(english.body).toContain(intro);
    expect(english.body).toContain('href="/auth/login"');
    expect(english.body).not.toContain('<script');
    expect(portuguese.body).toContain('Entrar com o Discord');
    expect((await app.inject({ url: '/assets/verify.css' })).headers['content-type']).toContain('text/css');
    expect(calls).toEqual([]);
  });

  it('is served below the path of the public address', async () => {
    const app = webApp({}, `${PUBLIC_URL}/staff`);

    const page = await app.inject({ url: '/staff' });
    const started = await start(app, '/staff');

    expect(page.body).toContain('href="/staff/auth/login"');
    expect((await app.inject({ url: '/staff/' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/' })).statusCode).toBe(404);
    expect(started.authorize.searchParams.get('redirect_uri')).toBe(`${PUBLIC_URL}/staff/auth/callback`);
  });

  it.each([
    ['HEAD', '/'],
    ['HEAD', '/auth/callback'],
    ['POST', '/'],
    ['OPTIONS', '/auth/login'],
    ['GET', '/nothing'],
    ['GET', '/auth/login/'],
  ] as const)('answers %s %s with 404', async (method, url) => {
    expect((await webApp().inject({ method, url })).statusCode).toBe(404);
  });
});

describe('a sign-in', () => {
  it('starts with no database write and sends Discord only what it needs', async () => {
    const { response, authorize: sent, cookie } = await start();

    expect(response.statusCode).toBe(302);
    expect(`${sent.origin}${sent.pathname}`).toBe('https://discord.com/oauth2/authorize');
    expect([...sent.searchParams.keys()].sort()).toEqual(
      ['client_id', 'code_challenge', 'code_challenge_method', 'prompt', 'redirect_uri', 'response_type', 'scope', 'state'],
    );
    expect(Object.fromEntries(sent.searchParams)).toMatchObject({
      scope: 'identify',
      code_challenge_method: 'S256',
      prompt: 'consent',
      redirect_uri: `${PUBLIC_URL}/auth/callback`,
    });
    expect(response.headers['set-cookie']).toMatch(
      /^__Host-empirebot_verify=v1\.[0-9]+\.[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect(cookie).not.toContain(sent.searchParams.get('state'));
    expect(await records()).toEqual([]);
  });

  it('records the login, lets the bot allow what needs it, and revokes the token', async () => {
    expect(await authorize()).toMatchObject({ allowed: false, reasonKey: 'errors.two_factor_required' });

    const response = await signIn();

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Verification complete.');
    expect(response.body).not.toContain('<a ');
    expect(response.headers['set-cookie']).toContain('Max-Age=0');
    expect(paths()).toEqual(['/oauth2/token', '/users/@me', '/oauth2/token/revoke']);
    expect(calls[2]?.body.get('token')).toBe(ACCESS);
    expect(await records()).toEqual(recorded);
    expect(await authorize()).toEqual({ allowed: true });
  });

  it('by an account without two-factor removes the record, whatever its roles and the mirror', async () => {
    await record();
    await query('DELETE FROM empirebot.permission_grant');
    await query('UPDATE empirebot.guild_sync SET heartbeat_at = now() - interval \'1 hour\'');
    discordSays.user = () => json({ id: USER, mfa_enabled: false });

    const response = await signIn();

    expect(response.statusCode).toBe(403);
    expect(response.body).toContain('does not have two-factor authentication on');
    expect(await records()).toEqual([]);
    expect(paths()).toContain('/oauth2/token/revoke');
    expect(lines.join('')).toContain('verify.removed');
  });

  it('by an account with no flag at all does the same, and the bot denies', async () => {
    await record();
    discordSays.user = () => json({ id: USER });

    await signIn();

    expect(await authorize()).toMatchObject({ allowed: false, reasonKey: 'errors.two_factor_required' });
  });

  it.each([
    ['holds no staff capability', 'DELETE FROM empirebot.permission_grant', 403, 'no staff permission'],
    ['cannot be judged yet', "UPDATE empirebot.guild_sync SET state = 'stale'", 503, 'still syncing'],
  ])('by an account that %s records nothing', async (_, change, status, text) => {
    await query(change);

    const response = await signIn();

    expect(response.statusCode).toBe(status);
    expect(response.body).toContain(text);
    expect(await records()).toEqual([]);
    expect(paths()).toContain('/oauth2/token/revoke');
  });
});

describe('a callback that is not of this browser and this flow', () => {
  const other = () => webApp().inject({ url: '/auth/login' });

  it.each<[string, (started: Started) => Promise<{ url?: string; cookie: string }>]>([
    ['without the cookie', async () => ({ cookie: '' })],
    ['with two flow cookies', async ({ cookie }) => ({ cookie: `${cookie}; ${cookie}` })],
    ['with an altered flow value', async ({ cookie }) => ({ cookie: `${cookie}x` })],
    ["with another flow's cookie", async () => ({ cookie: cookieOf(await other()) })],
    ['with an altered state', async ({ cookie, state }) => ({ cookie, url: callbackUrl(`${state}x`) })],
    ['with no state', async ({ cookie }) => ({ cookie, url: '/auth/callback?code=c&iss=https://discord.com' })],
    ['with no issuer', async ({ cookie, state }) => ({ cookie, url: `/auth/callback?code=c&state=${state}` })],
    ['with a wrong issuer', async ({ cookie, state }) => ({ cookie, url: callbackUrl(state, { iss: 'https://x.test' }) })],
    ['with no code', async ({ cookie, state }) => ({ cookie, url: `/auth/callback?state=${state}&iss=https://discord.com` })],
    ['with a parameter twice', async ({ cookie, state }) => ({ cookie, url: `${callbackUrl(state)}&code=again` })],
    ['with a value past 512 characters', async ({ cookie, state }) => ({ cookie, url: callbackUrl(state, { code: 'c'.repeat(513) }) })],
  ])('makes no call to Discord: %s', async (_, change) => {
    const app = webApp();
    const started = await start(app);
    const { url = callbackUrl(started.state), cookie } = await change(started);

    const response = await app.inject({ url, headers: { cookie } });

    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('expired or is not valid');
    expect(calls).toEqual([]);
  });

  it('makes none after 10 minutes either', async () => {
    const app = webApp();
    const started = await start(app);
    now += 600_000;

    expect((await callback(app, started)).statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('that Discord sends with an error is a cancellation, and nothing happens', async () => {
    const app = webApp();
    const started = await start(app);

    const response = await callback(app, started, `/auth/callback?error=access_denied&state=${started.state}`);

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('cancelled the authorization');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe('one flow', () => {
  it('makes one exchange, used twice or by two callbacks at once', async () => {
    const app = webApp();
    const started = await start(app);

    const both = await Promise.all([callback(app, started), callback(app, started)]);
    const again = await callback(app, started);

    expect(both.map(({ statusCode }) => statusCode).sort()).toEqual([200, 400]);
    expect(again.statusCode).toBe(400);
    expect(paths().filter((path) => path === '/oauth2/token')).toHaveLength(1);
  });

  it('sends its own verifier with whatever code arrives', async () => {
    const app = webApp();
    const first = await start(app);
    const second = await start(app);

    await callback(app, first, callbackUrl(first.state, { code: 'code-of-a' }));
    await callback(app, second, callbackUrl(second.state, { code: 'code-of-a' }));

    const verifiers = calls.filter(({ path }) => path === '/oauth2/token').map(({ body }) => body.get('code_verifier'));
    expect(new Set(verifiers).size).toBe(2);
  });
});

describe('when something fails', () => {
  it.each([
    ['the code is spent', () => json({ error: 'invalid_grant' }, 400), 400],
    ['Discord limits us', () => json({}, 429), 503],
    ['our secret is refused', () => json({ error: 'invalid_client' }, 401), 500],
    ['the exchange does not answer', () => Promise.reject(new TypeError('fetch failed')), 503],
  ])('%s: the right page and nothing written', async (_, token, status) => {
    await record();
    discordSays.token = token as typeof discordSays.token;

    const response = await signIn();

    expect(response.statusCode).toBe(status);
    expect(await records()).toEqual(recorded);
    expect(paths()).toEqual(['/oauth2/token']);
  });

  it.each([
    ['is malformed', () => json({ id: 'x', mfa_enabled: false })],
    ['is redirected or too slow', () => Promise.reject(new TypeError('fetch failed'))],
    ['is too large', () => json({ id: USER, mfa_enabled: false, filler: 'x'.repeat(65_536) })],
  ])('the answer about the user %s: no write, no delete, token revoked', async (_, user) => {
    await record();
    discordSays.user = user as typeof discordSays.user;

    const response = await signIn();

    expect(response.statusCode).toBe(503);
    expect(await records()).toEqual(recorded);
    expect(paths().at(-1)).toBe('/oauth2/token/revoke');
  });

  it('the database fails: 500, the step logged, the token revoked', async () => {
    const pool = database.pool('empirebot_web');
    const failing = {
      query: () => Promise.reject(new Error('no database')),
      connect: () => Promise.reject(new Error('no database')),
    } as unknown as typeof pool;

    const response = await signIn(webApp({ pool: failing }));

    expect(response.statusCode).toBe(500);
    expect(response.body).toContain('Something went wrong.');
    expect(paths().at(-1)).toBe('/oauth2/token/revoke');
    expect(lines.join('')).toContain('"step":"eligibility"');
  });

  it('the revocation fails: tried once more, logged, and the answer does not change', async () => {
    discordSays.revoke = () => json({}, 503);

    const response = await signIn();

    expect(response.statusCode).toBe(200);
    expect(paths().filter((path) => path === '/oauth2/token/revoke')).toHaveLength(2);
    expect(lines.join('')).toContain('verify.revoke_failed');
  });
});

describe('what is kept and written down', () => {
  it('holds no code, state, verifier, cookie, token or secret, in a log, a page or a row', async () => {
    const app = webApp();
    const pages: string[] = [];
    const secrets = [ACCESS, CLIENT_SECRET, SESSION_KEY, 'synthetic-code'];
    for (const user of [{ id: USER, mfa_enabled: true }, { id: USER }]) {
      discordSays.user = () => json(user);
      const started = await start(app);
      secrets.push(started.state, started.cookie.split('=')[1] ?? '');
      const response = await callback(app, started);
      pages.push(response.body, JSON.stringify(response.headers));
      secrets.push(calls.findLast(({ path }) => path === '/oauth2/token')?.body.get('code_verifier') ?? '');
    }

    const written = [lines.join(''), pages.join(''), JSON.stringify(await query('SELECT * FROM empirebot.staff_verification'))];
    for (const secret of secrets) {
      expect(secret.length).toBeGreaterThan(10);
      for (const text of written) expect(text).not.toContain(secret);
    }
    expect(lines.join('')).toContain('verify.recorded');
    expect(lines.join('')).not.toContain('/auth/callback');
  });
});
