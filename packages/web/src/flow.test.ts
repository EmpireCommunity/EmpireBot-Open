import { createHash } from 'node:crypto';

import { Secret } from '@empirecommunity/bot-core';
import { describe, expect, it } from 'vitest';

import { createUsedFlows, readFlow, sameState, startFlow } from './flow.js';

const key = new Secret('synthetic-session'.padEnd(32, '-'));
const otherKey = new Secret('synthetic-another'.padEnd(32, '-'));
const NOW = 1_800_000_000_000;

describe('the flow of a sign-in', () => {
  it('derives a state and a verifier from the value alone, apart from each other', () => {
    const flow = startFlow(key, NOW);

    expect(readFlow(key, flow.value, NOW)).toEqual(flow);
    expect(flow.state).not.toBe(flow.verifier);
    // What PKCE takes: 43 to 128 unreserved characters, and S256 of them.
    expect(flow.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(flow.challenge).toBe(createHash('sha256').update(flow.verifier).digest('base64url'));
    expect(readFlow(otherKey, flow.value, NOW)?.state).not.toBe(flow.state);
    expect(startFlow(key, NOW).state).not.toBe(flow.state);
  });

  it('lasts 10 minutes', () => {
    const flow = startFlow(key, NOW);

    expect(readFlow(key, flow.value, NOW + 599_000)).not.toBeNull();
    expect(readFlow(key, flow.value, NOW + 600_000)).toBeNull();
  });

  it.each(['', 'v1.1.x', 'v2.1900000000.' + 'a'.repeat(43), 'v1.x.' + 'a'.repeat(43), 'v1.1900000000.a b'])(
    'reads nothing from %j',
    (value) => {
      expect(readFlow(key, value, NOW)).toBeNull();
    },
  );

  it('takes only its own state', () => {
    const flow = startFlow(key, NOW);

    expect(sameState(flow, flow.state)).toBe(true);
    expect(sameState(flow, startFlow(key, NOW).state)).toBe(false);
    expect(sameState(flow, '')).toBe(false);
    expect(sameState(flow, `${flow.state}a`)).toBe(false);
  });

  it('is used once, and forgotten after it expires', () => {
    const used = createUsedFlows();
    const flow = startFlow(key, NOW);

    expect(used.take(flow, NOW)).toBe(true);
    expect(used.take(flow, NOW)).toBe(false);
    // Expired, its cookie is refused before this is asked: the memory is free again.
    expect(used.take(startFlow(key, NOW + 700_000), NOW + 700_000)).toBe(true);
    expect(used.take(flow, NOW + 700_000)).toBe(true);
  });
});
