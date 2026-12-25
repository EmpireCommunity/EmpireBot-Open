import type { MemberArrival } from '@empirecommunity/bot-contracts';
import type { Logger } from '@empirecommunity/bot-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createJoinQueue,
  JOIN_QUEUE_PER_SERVER,
  JOIN_QUEUE_TOTAL,
  UNAVAILABLE_RETRY_MS,
  UNJUDGED_MAX_MS,
} from './joins.js';
import { createRoleService } from './service.js';

const guild = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, fatal: () => undefined } as Logger;

afterEach(() => vi.useRealTimers());

const arrivals = (count: number): MemberArrival[] =>
  Array.from({ length: count }, (_, at) => {
    const userId = guild(1000 + at);
    return { userId, joinedAt: null, kind: 'screened', pending: false, bot: false };
  });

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
          told.push([guildId, [line].flat()[0]?.params]);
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

describe('a join that fails', () => {
  const queueWith = (join: () => Promise<{ ok: true }>, failures: string[], enabled = true) =>
    createJoinQueue({
      logger: { ...logger, error: (event: string) => void failures.push(event) },
      configuration: {
        isModuleEnabled: async () => enabled,
        readSettings: async () => ({ revision: 1, value: { joinRoleIds: [guild(5)], raidPause: false } }),
      },
      roles: { join },
      alerts: { tell: async () => true },
    });

  it('is logged and tried again', async () => {
    vi.useFakeTimers();
    const failures: string[] = [];
    let calls = 0;
    const queue = queueWith(async () => {
      calls += 1;
      if (calls === 1) throw new Error('down');
      return { ok: true };
    }, failures);

    await queue.arrived(guild(1), arrivals(2));
    await queue.idle();
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_RETRY_MS);
    await queue.idle();

    expect([calls, failures]).toEqual([3, ['roles.join_failed']]);
    await queue.stop();
  });

  it('is not tried while the module is off, or once the queue stopped', async () => {
    const join = vi.fn(async () => ({ ok: true }) as const);
    await queueWith(join, [], false).arrived(guild(1), arrivals(1));
    const stopped = queueWith(join, []);
    await stopped.stop();
    await stopped.arrived(guild(1), arrivals(1));

    expect(join).not.toHaveBeenCalled();
  });
});

describe('the join queue', () => {
  const settings = (raidPause: boolean) => ({
    isModuleEnabled: async () => true,
    readSettings: async () => ({ revision: 1, value: { joinRoleIds: [guild(5)], raidPause } }),
  });

  it('keeps the member while the server cannot be judged, and tries again later', async () => {
    vi.useFakeTimers();
    let fresh = false;
    const given: string[] = [];
    const queue = createJoinQueue({
      logger,
      configuration: settings(false),
      roles: {
        join: async ({ userId }) => {
          if (!fresh) return { ok: false, reasonKey: 'errors.permissions_unavailable' };
          given.push(userId);
          return { ok: true };
        },
      },
      alerts: { tell: async () => true },
    });

    await queue.arrived(guild(1), arrivals(2));
    await queue.idle();
    fresh = true;
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_RETRY_MS - 1);
    expect(given).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await queue.idle();

    expect(given).toEqual([guild(1000), guild(1001)]);
    await queue.stop();
  });

  it('drops who could not be judged for 10 minutes, tells staff how many, and goes on with who came since', async () => {
    vi.useFakeTimers();
    let fresh = false;
    const given: string[] = [];
    const told: unknown[] = [];
    const queue = createJoinQueue({
      logger,
      configuration: settings(false),
      roles: {
        join: async ({ userId }) => {
          if (!fresh) return { ok: false, reasonKey: 'errors.permissions_unavailable' };
          given.push(userId);
          return { ok: true };
        },
      },
      alerts: {
        tell: async (_, line) => {
          told.push(line);
          return true;
        },
      },
    });

    await queue.arrived(guild(1), arrivals(2));
    await vi.advanceTimersByTimeAsync(UNJUDGED_MAX_MS);
    await queue.arrived(guild(1), [{ userId: guild(1002), joinedAt: null, kind: 'screened', pending: false, bot: false }]);
    fresh = true;
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_RETRY_MS);
    await queue.idle();

    expect(given).toEqual([guild(1002)]);
    expect(told).toEqual([{ key: 'roles.alerts.dropped', params: { count: 2 } }]);
    await queue.stop();
  });

  it('drops nobody for two short spells more than 10 minutes apart', async () => {
    vi.useFakeTimers();
    const given: string[] = [];
    const told: unknown[] = [];
    let calls = 0;
    const queue = createJoinQueue({
      logger,
      configuration: settings(false),
      roles: {
        join: async ({ userId }) => {
          calls += 1;
          // The first try, and the second member 12 minutes later.
          if (calls === 3) vi.setSystemTime(Date.now() + 12 * 60_000);
          if (calls === 1 || calls === 3) return { ok: false, reasonKey: 'errors.permissions_unavailable' };
          given.push(userId);
          return { ok: true };
        },
      },
      alerts: {
        tell: async (_, line) => {
          told.push(line);
          return true;
        },
      },
    });

    await queue.arrived(guild(1), arrivals(3));
    for (let spell = 0; spell < 2; spell += 1) await vi.advanceTimersByTimeAsync(UNAVAILABLE_RETRY_MS);
    await queue.idle();

    expect([given, told]).toEqual([[guild(1000), guild(1001), guild(1002)], []]);
    await queue.stop();
  });

  it.each([
    ['give both the role when the stop ends', 1, 2, []],
    ['drop and count both when Discord still refuses', Infinity, 0, [{ count: 2 }]],
  ])('after a refused call keeps who waits, to %s', async (_, refusals, expected, dropped) => {
    vi.useFakeTimers();
    let calls = 0;
    let given = 0;
    const told: { key: string; params?: unknown }[] = [];
    const alerts = {
      tell: async (__: string, line: unknown) => {
        told.push(line as { key: string });
        return true;
      },
    };
    const roles = createRoleService({
      authorizer: { authorize: async () => ({ allowed: true }) },
      configuration: {
        isModuleEnabled: async () => true,
        readSettings: async () => ({ revision: 1, value: { joinRoleIds: [guild(5)] } }),
      },
      alerts,
      logger,
      pending: async () => false,
      botMayGive: async () => true,
      port: {
        member: async () => ({ roleIds: [], timedOutUntil: null }),
        removeRole: async () => 'done',
        addRole: async () => {
          calls += 1;
          if (calls <= refusals) return 'refused';
          given += 1;
          return 'done';
        },
      },
    });
    const queue = createJoinQueue({ logger, roles, configuration: settings(false), alerts });

    await queue.arrived(guild(1), arrivals(2));
    await queue.idle();
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await queue.idle();

    expect(given).toBe(expected);
    expect(told.filter(({ key }) => key === 'roles.alerts.dropped').map(({ params }) => params)).toEqual(dropped);
    await queue.stop();
  });

  it('puts a member whose read fails behind the others, so that they are tried', async () => {
    vi.useFakeTimers();
    const tried: string[] = [];
    const queue = createJoinQueue({
      logger,
      configuration: settings(false),
      roles: {
        join: async ({ userId }) => {
          tried.push(userId);
          if (userId === guild(1000)) throw new Error('down');
          return { ok: true };
        },
      },
      alerts: { tell: async () => true },
    });

    await queue.arrived(guild(1), arrivals(2));
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_RETRY_MS);
    await queue.idle();

    expect(tried).toEqual([guild(1000), guild(1001), guild(1000)]);
    await queue.stop();
  });

  it('goes on after a wait with the roles not yet given, so that one taken off meanwhile stays off', async () => {
    vi.useFakeTimers();
    let fresh = false;
    const tried: string[] = [];
    const queue = createJoinQueue({
      logger,
      configuration: {
        isModuleEnabled: async () => true,
        readSettings: async () => ({ revision: 1, value: { joinRoleIds: [guild(5), guild(6)], raidPause: false } }),
      },
      roles: {
        join: async (_, roleId) => {
          tried.push(roleId);
          if (roleId === guild(6) && !fresh) return { ok: false, reasonKey: 'errors.permissions_unavailable' };
          return { ok: true };
        },
      },
      alerts: { tell: async () => true },
    });

    await queue.arrived(guild(1), arrivals(1));
    await queue.idle();
    fresh = true;
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_RETRY_MS);
    await queue.idle();

    expect(tried).toEqual([guild(5), guild(6), guild(6)]);
    await queue.stop();
  });

  it('drops once a member whose read always fails, while the others get their roles', async () => {
    vi.useFakeTimers();
    let fresh = true;
    const given: string[] = [];
    const told: unknown[] = [];
    const queue = createJoinQueue({
      logger,
      configuration: settings(false),
      roles: {
        join: async ({ userId }) => {
          if (userId === guild(1000)) throw new Error('unreadable');
          if (!fresh) return { ok: false, reasonKey: 'errors.permissions_unavailable' };
          given.push(userId);
          return { ok: true };
        },
      },
      alerts: {
        tell: async (_, line) => {
          told.push(line);
          return true;
        },
      },
    });
    const healthy = Array.from({ length: 15 }, (_, at) => guild(1001 + at));

    await queue.arrived(guild(1), arrivals(1));
    for (const [minute, userId] of healthy.entries()) {
      // The server cannot be judged for a while too: nobody else is dropped for it.
      fresh = minute < 3 || minute > 6;
      await queue.arrived(guild(1), [{ userId, joinedAt: null, kind: 'screened', pending: false, bot: false }]);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    await queue.idle();

    expect(given.sort()).toEqual(healthy);
    expect(told).toEqual([{ key: 'roles.alerts.dropped', params: { count: 1 } }]);
    await queue.stop();
  });

  it('drops nobody for one failure that passed, when another fails much later', async () => {
    vi.useFakeTimers();
    const [first, second] = [guild(1001), guild(1002)];
    const tried = new Set<string>();
    const given: string[] = [];
    const told: unknown[] = [];
    const queue = createJoinQueue({
      logger,
      configuration: settings(false),
      roles: {
        join: async ({ userId }) => {
          if (tried.has(userId)) {
            given.push(userId);
            return { ok: true };
          }
          tried.add(userId);
          // The second is slow to fail: by then the failure of the first is 11 minutes old.
          if (userId === second) await new Promise((resolve) => setTimeout(resolve, 11 * 60_000));
          throw new Error('once');
        },
      },
      alerts: {
        tell: async (_, line) => {
          told.push(line);
          return true;
        },
      },
    });

    // In one batch: both wait when the first fails.
    await queue.arrived(
      guild(1),
      [first, second].map((userId) => ({ userId, joinedAt: null, kind: 'screened', pending: false, bot: false })),
    );
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    await queue.idle();

    expect([given.sort(), told]).toEqual([[first, second], []]);
    await queue.stop();
  });

  it('counts a member once towards the raid pause, however often they return', async () => {
    const told: unknown[] = [];
    const queue = createJoinQueue({
      logger,
      configuration: settings(true),
      roles: { join: async () => ({ ok: true }) },
      alerts: {
        tell: async (_, line) => {
          told.push(line);
          return true;
        },
      },
    });
    const again = {
      userId: guild(1000),
      joinedAt: new Date().toISOString(),
      kind: 'joined',
      pending: false,
      bot: false,
    } as const;

    for (let at = 0; at < 60; at += 1) await queue.arrived(guild(1), [again]);

    expect(told).toEqual([]);
    await queue.stop();
  });
});
