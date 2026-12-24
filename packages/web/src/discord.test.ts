// The calls to Discord, against a fake of the platform's fetch: no test reaches Discord.
import { Secret } from '@empirecommunity/bot-core';
import { describe, expect, it, vi } from 'vitest';

import { createDiscordLogin } from './discord.js';

const ID = '100000000000000001';
const USER = '200000000000000002';

function login(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const send = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  });
  const discord = createDiscordLogin({
    clientId: ID,
    clientSecret: new Secret('synthetic-client'),
    redirectUri: 'https://staff.example.com/auth/callback',
    fetch: send as typeof fetch,
  });
  return { discord, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const grant = { access_token: 'synthetic-access', token_type: 'Bearer', scope: 'identify' };
const headersOf = (call: { init: RequestInit } | undefined) => call?.init.headers as Record<string, string>;

describe('the calls to Discord', () => {
  it('exchange the code with the verifier, form encoded, the client by HTTP Basic, following no redirect', async () => {
    const { discord, calls } = login(() => json(grant));

    const exchange = await discord.exchangeCode('the-code', 'the-verifier');

    expect(exchange.ok && exchange.token.reveal()).toBe('synthetic-access');
    const [call] = calls;
    expect(call?.url).toBe('https://discord.com/api/v10/oauth2/token');
    expect(call?.init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(headersOf(calls[0])['content-type']).toBe('application/x-www-form-urlencoded');
    expect(headersOf(calls[0])['authorization']).toBe(
      `Basic ${Buffer.from(`${ID}:synthetic-client`).toString('base64')}`,
    );
    expect(Object.fromEntries(new URLSearchParams(call?.init.body as string))).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: 'https://staff.example.com/auth/callback',
      code_verifier: 'the-verifier',
    });
  });

  it('read the id and the two-factor flag of the user with the token, and revoke it', async () => {
    const answers = [json({ id: USER, mfa_enabled: true, username: 'someone' }), json('', 200)];
    const { discord, calls } = login(() => answers.shift() ?? json({}, 500));
    const token = new Secret('synthetic-access');

    expect(await discord.currentUser(token)).toEqual({ ok: true, id: USER, mfaEnabled: true });
    expect(await discord.revokeToken(token)).toEqual({ ok: true });

    expect(calls.map(({ url }) => url)).toEqual([
      'https://discord.com/api/v10/users/@me',
      'https://discord.com/api/v10/oauth2/token/revoke',
    ]);
    expect(headersOf(calls[0])['authorization']).toBe('Bearer synthetic-access');
    expect(new URLSearchParams(calls[1]?.init.body as string).get('token')).toBe('synthetic-access');
  });

  it.each([
    ['false', { id: USER, mfa_enabled: false }],
    ['absent', { id: USER }],
  ])('take a two-factor flag that is %s as off', async (_, user) => {
    const { discord } = login(() => json(user));

    expect(await discord.currentUser(new Secret('t'))).toEqual({ ok: true, id: USER, mfaEnabled: false });
  });

  it.each([
    ['no id', () => json({ mfa_enabled: true })],
    ['an id that is not one', () => json({ id: '12', mfa_enabled: true })],
    ['a number for the id', () => json({ id: 200000000000, mfa_enabled: true })],
    ['a flag that is no boolean', () => json({ id: USER, mfa_enabled: 'true' })],
    ['a null flag', () => json({ id: USER, mfa_enabled: null })],
    ['more than 64 KiB', () => json({ id: USER, mfa_enabled: true, filler: 'x'.repeat(65_536) })],
    ['no JSON', () => json('<html>')],
    ['a list', () => json([USER])],
    ['an error status', () => json({ id: USER, mfa_enabled: true }, 500)],
    ['nothing: refused, redirected or too slow', () => Promise.reject(new TypeError('fetch failed'))],
  ])('give no user when the answer holds %s', async (_, respond) => {
    const { discord } = login(respond);

    expect(await discord.currentUser(new Secret('t'))).toMatchObject({ ok: false, failure: 'unavailable' });
  });

  it.each([
    ['a spent or foreign code', () => json({ error: 'invalid_grant' }, 400), { failure: 'invalid_grant' }],
    ['a wrong client secret', () => json({ error: 'invalid_client' }, 401), { failure: 'client_refused' }],
    ['another refusal', () => json({ error: 'invalid_request' }, 400), { failure: 'unavailable' }],
    ['a pause', () => json({}, 429, { 'retry-after': '7.5' }), { status: 429, retryAfterSeconds: 8 }],
    ['a pause of no length', () => json({}, 429, { 'retry-after': 'soon' }), { status: 429 }],
    ['an answer that is no JSON', () => json('<html>'), { failure: 'unavailable' }],
    ['an answer without a token', () => json({ token_type: 'Bearer', scope: 'identify' }), { failure: 'unavailable' }],
    ['more than 64 KiB', () => json({ ...grant, filler: 'x'.repeat(65_536) }), { failure: 'unavailable' }],
    ['nothing', () => Promise.reject(new TypeError('fetch failed')), { failure: 'unavailable' }],
  ])('give no token on %s', async (_, respond, expected) => {
    const { discord } = login(respond);

    const exchange = await discord.exchangeCode('c', 'v');

    expect(exchange).toMatchObject({ ok: false, ...expected });
    expect(exchange).not.toHaveProperty('token');
    if (!exchange.ok && !('retryAfterSeconds' in expected)) expect(exchange).not.toHaveProperty('retryAfterSeconds');
  });

  it.each([
    ['is no Bearer token', { ...grant, token_type: 'MAC' }],
    ['does not hold identify', { ...grant, scope: 'email' }],
  ])('refuse a token that %s, and hand it over to be revoked', async (_, body) => {
    const { discord } = login(() => json(body));

    const exchange = await discord.exchangeCode('c', 'v');

    expect(exchange).toMatchObject({ ok: false, failure: 'unavailable' });
    expect(!exchange.ok && exchange.token?.reveal()).toBe('synthetic-access');
  });
});
