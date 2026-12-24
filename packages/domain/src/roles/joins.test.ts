import type { MemberArrival } from '@empirecommunity/bot-contracts';
import type { Logger } from '@empirecommunity/bot-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createJoinQueue, JOIN_QUEUE_PER_SERVER, JOIN_QUEUE_TOTAL } from './joins.js';

const guild = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, fatal: () => undefined } as Logger;

afterEach(() => vi.useRealTimers());

const arrivals = (count: number): MemberArrival[] =>
  Array.from({ length: count }, (_, at) => ({ userId: guild(1000 + at), joinedAt: null, kind: 'screened', pending: false }));

describe('the join queue', () => {
  it('is bounded per server and in all, and tells each how many it dropped, at most once in 10 minutes', async () => {
    vi.useFakeTimers();
    const given = new Map<string, number>();
    const told: [string, unknown][] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const queue = createJoinQueue({
      logger,
      configuration: {
        isModuleEnabled: async () => true,
        readSettings: async () => ({ revision: 1, value: { joinRoleIds: [guild(5)], raidPause: true } }),
      },
      roles: {
        join: async ({ guildId }) => {
          await held;
          given.set(guildId, (given.get(guildId) ?? 0) + 1);
          return { ok: true };
        },
      },
      alerts: {
        tell: async (guildId, line) => {
          told.push([guildId, line.params]);
          return true;
        },
      },
    });

    // The first of each server is taken as soon as they are queued, so it no longer counts against the bounds.
    await queue.arrived(guild(1), arrivals(JOIN_QUEUE_PER_SERVER + 201));
    for (let at = 2; at <= 5; at += 1) await queue.arrived(guild(at), arrivals(JOIN_QUEUE_PER_SERVER + 1));
    await queue.arrived(guild(6), arrivals(10));
    await queue.arrived(guild(1), arrivals(5));

    // The last server found room for only half of its ten.
    expect(told).toEqual(
      [201, 1, 1, 1, 1, 5].map((count, at) => [guild(at + 1), { count }]),
    );
    release();
    await queue.idle();
    const total = [...given.values()].reduce((sum, one) => sum + one, 0);
    expect(total).toBe(JOIN_QUEUE_TOTAL + 6);
    expect(given.get(guild(1))).toBe(JOIN_QUEUE_PER_SERVER + 1);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(told.at(-1)).toEqual([guild(1), { count: 4 }]);
    await queue.stop();
  });
});
