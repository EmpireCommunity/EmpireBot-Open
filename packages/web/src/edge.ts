import type { EdgeAccess } from '@empirecommunity/bot-core';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';

/**
 * The optional check of Cloudflare Access (docs/contracts/panel.md): a second gate, never an identity. Whatever goes
 * wrong, keys that cannot be fetched included, the answer is no.
 */

const TIMEOUT_MS = 5000;
const REFETCH_MS = 30_000;

export function createEdgeCheck(
  { teamDomain, audience }: EdgeAccess,
  clock: () => number,
  /** The platform's unless a test gives one. */
  send: typeof fetch = (...request) => fetch(...request),
) {
  const issuer = `https://${teamDomain}`;
  let fetched = Number.NEGATIVE_INFINITY;
  const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), {
    timeoutDuration: TIMEOUT_MS,
    cooldownDuration: REFETCH_MS,
    // The library's own pause starts at a fetch that worked: this one also holds when the keys cannot be had.
    [customFetch]: (url, init) => {
      const now = clock();
      if (now - fetched < REFETCH_MS) return Promise.reject(new Error('the keys were asked for a moment ago'));
      fetched = now;
      return send(url, init);
    },
  });

  return async (assertion: string | string[] | undefined): Promise<boolean> => {
    if (typeof assertion !== 'string') return false;
    try {
      await jwtVerify(assertion, keys, {
        algorithms: ['RS256'],
        issuer,
        audience,
        requiredClaims: ['exp'],
        currentDate: new Date(clock()),
      });
      return true;
    } catch {
      return false;
    }
  };
}
