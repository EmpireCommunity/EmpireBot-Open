import type { MemberArrival } from '@empirecommunity/bot-contracts';
import type { Logger } from '@empirecommunity/bot-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createGreeter,
  GREETING_INTERVAL_MS,
  GREETING_REFUSED_PAUSE_MS,
  GREETING_REPEAT_MS,
  type GreeterOptions,
  type WelcomeSettings,
} from './greeter.js';

const id = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const GUILD = id(1);
const CHANNEL = id(500);
const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as Logger;

const joined = (end: number, more: Partial<MemberArrival> = {}): MemberArrival => ({
  userId: id(end),
  joinedAt: new Date().toISOString(),
  kind: 'joined',
  pending: false,
  bot: false,
  ...more,
});

let settings: WelcomeSettings;
let enabled: boolean;
let posts: { text: string; users: readonly string[] }[];
let told: unknown[];
let fail: boolean;

const greeter = (options: Partial<GreeterOptions> = {}) =>
  createGreeter({
    configuration: {
      isModuleEnabled: async () => enabled,
      readSettings: async () => ({ revision: 1, value: { ...settings } }),
    },
    blockedAmong: async (_, userIds) => new Set(userIds.filter((userId) => userId === id(66))),
    server: async () => ({ name: 'My *server* [x', members: 42 }),
    escape: (value) => value.replace(/[*_[\]()<]/g, '\\$&'),
    post: async (_, __, compose, users) => {
      if (fail) throw Object.assign(new Error('no access'), { status: 403 });
      posts.push({ text: compose((key, params) => `${key}:${String(params?.['count'])}`), users });
    },
    alerts: {
      tell: async (_, line) => {
        told.push(line);
        return true;
      },
    },
    logger,
    ...options,
  });

const settle = () => vi.advanceTimersByTimeAsync(0);
const next = () => vi.advanceTimersByTimeAsync(GREETING_INTERVAL_MS);

beforeEach(() => {
  vi.useFakeTimers();
  settings = {
    welcomeChannelId: CHANNEL,
    welcomeText: 'Hi {member}, {server} has {count}. {username} {other}',
    farewellChannelId: CHANNEL,
    farewellText: 'Bye {username} {member}',
  };
  [enabled, posts, told, fail] = [true, [], [], false];
});
afterEach(() => vi.useRealTimers());

describe('greetings', () => {
  it('put a burst of 200 joins in one message per 10 s, naming 10 and counting the rest', async () => {
    const one = greeter();

    await one.arrived(
      GUILD,
      Array.from({ length: 100 }, (_, at) => joined(1000 + at)),
    );
    await settle();
    await one.arrived(
      GUILD,
      Array.from({ length: 100 }, (_, at) => joined(2000 + at)),
    );
    await settle();
    await vi.advanceTimersByTimeAsync(GREETING_INTERVAL_MS - 1);
    expect(posts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(posts).toHaveLength(2);
    const named = Array.from({ length: 10 }, (_, at) => id(1000 + at));
    expect(posts[0]?.users).toEqual(named);
    const mentions = named.map((user) => `<@${user}>`).join(', ');
    expect(posts[0]?.text).toBe(`Hi ${mentions} welcome.more:90, My \\*server\\* \\[x has 42. {username} {other}`);
    await one.stop();
  });

  it('name who leaves by their account name, escaped, and pings nobody', async () => {
    const one = greeter();

    await one.left(GUILD, { userId: id(20), username: 'a_b', bot: false, pending: false });
    await settle();

    expect(posts).toEqual([{ text: 'Bye a\\_b {member}', users: [] }]);
    await one.stop();
  });

  it('give each greeting its own turn in a shared channel', async () => {
    const one = greeter();

    await one.arrived(GUILD, [joined(20)]);
    await one.left(GUILD, { userId: id(21), username: 'x', bot: false, pending: null });
    await settle();
    expect(posts).toHaveLength(1);
    await next();

    expect(posts.map(({ users }) => users.length)).toEqual([1, 0]);
    await one.stop();
  });

  it('leave out bots, who is on the screening, who is blocked and a join found too late', async () => {
    const one = greeter();
    const late = new Date(Date.now() - 25 * 3_600_000).toISOString();

    await one.arrived(GUILD, [
      joined(20, { bot: true }),
      joined(21, { pending: true }),
      joined(22, { pending: null }),
      joined(66),
      joined(23, { joinedAt: late }),
      joined(24, { joinedAt: late, kind: 'screened' }),
      // Found in the member list, as after a long absence.
      joined(25, { joinedAt: late, kind: 'screened', listed: true }),
    ]);
    await one.left(GUILD, { userId: id(20), username: 'bot', bot: true, pending: false });
    await one.left(GUILD, { userId: id(21), username: 'waiting', bot: false, pending: true });
    await one.left(GUILD, { userId: id(66), username: 'blocked', bot: false, pending: false });
    await next();
    await next();

    expect(posts.map(({ users }) => users)).toEqual([[id(24)]]);
    await one.stop();
  });

  it('post what the settings say when the turn comes', async () => {
    const one = greeter();

    await one.arrived(GUILD, [joined(20)]);
    enabled = false;
    await settle();
    enabled = true;
    await one.arrived(GUILD, [joined(21)]);
    settings = { ...settings, welcomeChannelId: id(501) };
    await next();
    settings = { ...settings, welcomeText: null };
    await one.arrived(GUILD, [joined(22)]);
    await next();

    expect(posts).toEqual([]);
    await one.stop();
  });

  it('tell staff once that it cannot post, and again only after a message went through', async () => {
    const one = greeter();
    const join = async (end: number) => {
      await one.arrived(GUILD, [joined(end)]);
      await vi.advanceTimersByTimeAsync(GREETING_REFUSED_PAUSE_MS);
    };

    fail = true;
    await join(20);
    await join(21);
    fail = false;
    await join(22);
    fail = true;
    await join(23);

    expect(told).toEqual(Array(2).fill({ key: 'welcome.alerts.postFailed', params: { channel: CHANNEL } }));
    await one.stop();
    await join(24);
    expect(posts).toHaveLength(1);
  });

  it('greet a member once in 10 minutes, however often they leave and come back', async () => {
    const one = greeter();
    const eleventh = id(30);
    const loop = async () => {
      await one.arrived(GUILD, [joined(30)]);
      await one.left(GUILD, { userId: eleventh, username: 'x', bot: false, pending: false });
    };

    await one.arrived(
      GUILD,
      Array.from({ length: 10 }, (_, at) => joined(20 + at)),
    );
    for (let at = 0; at < 50; at += 1) await loop();
    await next();
    await loop();
    await next();

    expect(posts.map(({ users }) => users.length)).toEqual([10, 0]);
    expect(posts[0]?.text).toContain('welcome.more:1,');
    await vi.advanceTimersByTimeAsync(GREETING_REPEAT_MS);
    await loop();
    await next();
    await next();
    expect(posts).toHaveLength(4);
    await one.stop();
  });

  it('look up one batch in one go, and count without looking past the first hundred', async () => {
    const blockedAmong = vi.fn(async () => new Set<string>());
    const one = greeter({ blockedAmong });

    await one.arrived(
      GUILD,
      Array.from({ length: 500 }, (_, at) => joined(1000 + at)),
    );
    await settle();

    expect(blockedAmong.mock.calls).toEqual([[GUILD, Array.from({ length: 100 }, (_, at) => id(1000 + at))]]);
    expect(posts[0]?.text).toContain('welcome.more:490');
    await one.stop();
  });

  it('say nothing to staff about a failure that passes by itself', async () => {
    const one = greeter({
      post: async () => {
        throw Object.assign(new Error('unavailable'), { status: 503 });
      },
    });

    await one.arrived(GUILD, [joined(20)]);
    await settle();

    expect(told).toEqual([]);
    await one.stop();
  });

  it('wait 10 minutes after Discord refuses a post', async () => {
    const tried = vi.fn(async () => {
      throw Object.assign(new Error('Missing Access'), { status: 403 });
    });
    const one = greeter({ post: tried });

    await one.arrived(GUILD, [joined(20)]);
    await settle();
    await one.arrived(GUILD, [joined(21)]);
    await vi.advanceTimersByTimeAsync(GREETING_REFUSED_PAUSE_MS - 1);
    expect(tried).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(tried).toHaveBeenCalledTimes(2);
    await one.stop();
  });
});
