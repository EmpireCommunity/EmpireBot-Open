import type { CooldownFacts } from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { type CooldownQuery, cooldownSeconds, createCooldownService } from './cooldown.js';

const query: CooldownQuery = {
  guildId: '1',
  userId: '2',
  command: 'lab.echo',
  seconds: 30,
  channelId: 'thread',
  threadParentId: 'parent',
  actorRoleIds: ['a', 'b'],
};
const override = (subjectType: 'role' | 'channel', subjectId: string, seconds: number) => ({
  subjectType,
  subjectId,
  seconds,
});

describe('the seconds that apply', () => {
  it.each<[string, CooldownFacts['overrides'], number]>([
    ['the manifest, with no override', [], 30],
    ['the smallest of the roles', [override('role', 'a', 20), override('role', 'b', 10)], 10],
    ['that of @everyone, a role like any', [override('role', '1', 5)], 5],
    ['a role over a channel, even a longer one', [override('role', 'a', 90), override('channel', 'thread', 1)], 90],
    ['the thread over its parent', [override('channel', 'parent', 9), override('channel', 'thread', 8)], 8],
    ['the parent over the category', [override('channel', 'category', 7), override('channel', 'parent', 6)], 6],
    ['the category', [override('channel', 'category', 7)], 7],
    ['none of someone else', [override('role', 'c', 0), override('channel', 'other', 0)], 30],
  ])('are %s', (_, overrides, expected) => {
    expect(cooldownSeconds(query, { overrides, categoryId: 'category' })).toBe(expected);
  });
});

describe('a cooldown', () => {
  const service = (seconds: number | null = null) => {
    const clock = { time: 1000 };
    const overrides = seconds === null ? [] : [override('role', '1', seconds)];
    const pool = { query: async () => ({ rows: [{ overrides, categoryId: null }] }) };
    return { clock, ...createCooldownService({ pool: pool as never, now: () => clock.time }) };
  };

  it('reads nothing for a fixed one', async () => {
    const pool = { query: async () => Promise.reject(new Error('read')) };
    const { check } = createCooldownService({ pool: pool as never });

    expect(await check({ ...query, fixed: true })).toEqual({ allowed: true });
    expect(await check({ ...query, fixed: true })).toMatchObject({ allowed: false });
  });

  it('refuses until it ends, per member and command', async () => {
    const { check, clock } = service();
    expect(await check(query)).toEqual({ allowed: true });
    clock.time += 20_000;

    expect(await check(query)).toEqual({ allowed: false, retryAfterSeconds: 10 });
    expect(await check({ ...query, userId: '3' })).toEqual({ allowed: true });
    expect(await check({ ...query, command: 'lab.other' })).toEqual({ allowed: true });
    clock.time += 10_000;
    expect(await check(query)).toEqual({ allowed: true });
  });

  it('lets one of two uses at once through', async () => {
    const { check } = service();

    const results = await Promise.all([check(query), check(query)]);

    expect(results.map(({ allowed }) => allowed)).toEqual([true, false]);
  });

  it('is none when an override says 0', async () => {
    const { check } = service(0);
    await check(query);

    expect(await check(query)).toEqual({ allowed: true });
  });

  it('takes the category of a thread from its parent', async () => {
    // Only the parent channel is in a category, and that category has an override.
    const overrides = [override('channel', 'category', 7)];
    const pool = {
      query: async (_: string, [, , channelId]: string[]) => ({
        rows: [{ overrides, categoryId: channelId === 'parent' ? 'category' : null }],
      }),
    };
    const { check } = createCooldownService({ pool: pool as never, now: () => 1000 });
    await check(query);

    expect(await check(query)).toEqual({ allowed: false, retryAfterSeconds: 7 });
  });

  it('takes no override for a command that accepts none', async () => {
    const { check } = service(0);
    const preferences = { ...query, command: 'core.preferences', seconds: 3 };
    await check(preferences);

    expect(await check(preferences)).toMatchObject({ allowed: false });
  });
});
