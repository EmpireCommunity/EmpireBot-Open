// The check of Cloudflare Access with keys made here: no test reaches the team's address.
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createEdgeCheck } from './edge.js';

const access = { teamDomain: 'team.cloudflareaccess.com', audience: 'f00d' };
const ISSUER = `https://${access.teamDomain}`;
const NOW = 1_800_000_000_000;

let key: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let jwk: object;
beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'current', alg: 'RS256' };
});

interface Claims {
  readonly iss?: string;
  readonly aud?: string;
  readonly exp?: number | null;
  readonly nbf?: number;
  readonly kid?: string;
}

function assertion({ iss = ISSUER, aud = access.audience, exp = 60, nbf, kid = 'current' }: Claims = {}, signer = key) {
  const jwt = new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid }).setIssuer(iss).setAudience(aud);
  if (exp !== null) jwt.setExpirationTime(NOW / 1000 + exp);
  if (nbf !== undefined) jwt.setNotBefore(NOW / 1000 + nbf);
  return jwt.sign(signer);
}

function check(respond: () => Response = () => new Response(JSON.stringify({ keys: [jwk] }))) {
  let now = NOW;
  const send = vi.fn<(...request: unknown[]) => Promise<Response>>(async () => respond());
  const passes = createEdgeCheck(access, () => now, send as unknown as typeof fetch);
  return { passes, send, later: (ms: number) => (now += ms) };
}

const unsigned = (header: object) =>
  `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(
    JSON.stringify({ iss: ISSUER, aud: access.audience, exp: NOW / 1000 + 60 }),
  ).toString('base64url')}.`;

describe('the edge access check', () => {
  it('passes a token of the team for this application, with keys from the team only', async () => {
    const { passes, send } = check();

    expect(await passes(await assertion())).toBe(true);

    expect(String(send.mock.calls[0]?.[0])).toBe(`${ISSUER}/cdn-cgi/access/certs`);
    expect(send.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it.each<[string, Claims]>([
    ['another audience', { aud: 'beef' }],
    ['another issuer', { iss: 'https://other.cloudflareaccess.com' }],
    ['expired', { exp: -1 }],
    ['not valid yet', { nbf: 60 }],
    ['without an expiry', { exp: null }],
    ['signed by an unknown key id', { kid: 'other' }],
  ])('refuses one of %s', async (_, claims) => {
    expect(await check().passes(await assertion(claims))).toBe(false);
  });

  it('refuses a signature of another key, no signature, another algorithm and no token', async () => {
    const { passes } = check();
    const forged = await assertion({}, (await generateKeyPair('RS256')).privateKey);
    const symmetric = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', kid: 'current' })
      .setIssuer(ISSUER)
      .setAudience(access.audience)
      .setExpirationTime(NOW / 1000 + 60)
      .sign(new TextEncoder().encode('synthetic'.padEnd(32, '-')));

    for (const bad of [forged, symmetric, unsigned({ alg: 'none' }), 'x.y.z', '', undefined, ['a', 'b']]) {
      expect(await passes(bad)).toBe(false);
    }
  });

  it('asks for the keys once for a flood of unknown key ids, and again after 30 s', async () => {
    const { passes, send, later } = check();
    const unknown = await assertion({ kid: 'other', exp: 120 });

    for (let at = 0; at < 5; at += 1) await passes(unknown);
    expect(send).toHaveBeenCalledOnce();

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
    try {
      later(31_000);
      await passes(unknown);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['do not answer', () => { throw new TypeError('fetch failed'); }],
    ['answer an error', () => new Response('', { status: 500 })],
    ['answer a redirect', () => new Response('', { status: 302, headers: { location: 'https://x.test' } })],
  ])('refuses while the keys %s, without asking more than once in 30 s', async (_, respond) => {
    const { passes, send, later } = check(respond as () => Response);
    const good = await assertion({ exp: 120 });

    expect(await passes(good)).toBe(false);
    expect(await passes(good)).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    later(31_000);
    expect(await passes(good)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
