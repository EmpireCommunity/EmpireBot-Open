import { describe, expect, it } from 'vitest';

import { AUTOMOD_DEFAULTS, type AutomodSettings, FLOOD_LEVELS, isExempt, judge, REPEATED_LEVELS, type Seen } from './rules.js';

const CHANNEL = '1300000000000000001';
const BAIT = '1300000000000000002';

const on = (level: 'strict' | 'normal' | 'relaxed', rule: 'flood' | 'repeated'): AutomodSettings => ({
  ...AUTOMOD_DEFAULTS,
  [rule]: { level, action: 'mute', mute: '10m' },
});

// `count` messages, the last posted `spread` seconds after the first.
const posted = (count: number, spread: number, extra: (at: number) => Partial<Seen> = () => ({})): Seen[] =>
  Array.from({ length: count }, (_, index) => ({
    messageId: String(1_300_000_000_000_000_100n + BigInt(index)),
    channelId: CHANNEL,
    at: 1_000_000 + Math.round((spread * 1000 * index) / Math.max(1, count - 1)),
    text: 'same',
    ...extra(index),
  }));
const last = (seen: Seen[]) => seen.at(-1) as Seen;

describe.each([
  ['flood', FLOOD_LEVELS],
  ['repeated', REPEATED_LEVELS],
] as const)('the rule %s', (rule, levels) => {
  it.each(['strict', 'normal', 'relaxed'] as const)('acts at its %s level and not one below', (level) => {
    const { messages, seconds } = levels[level];
    const settings = on(level, rule);
    const at = posted(messages, seconds - 1);
    const fewer = posted(messages - 1, seconds - 1);
    const slower = posted(messages, seconds);

    expect(judge(settings, at, last(at))?.rule).toBe(rule);
    expect(judge(settings, fewer, last(fewer))).toBeNull();
    expect(judge(settings, slower, last(slower))).toBeNull();
  });
});

describe('the rules', () => {
  it('never call repeated a message without text, such as three pictures or three forwards', () => {
    const seen = posted(8, 1, () => ({ text: null }));

    expect(judge(on('strict', 'repeated'), seen, last(seen))).toBeNull();
  });

  it('act on any message of the bait channel, before the others, and on nothing when all are off', () => {
    const seen = posted(8, 1, () => ({ channelId: BAIT }));
    const settings = { ...on('strict', 'flood'), bait: { ...AUTOMOD_DEFAULTS.bait, channelId: BAIT } };

    expect(judge(settings, seen, last(seen))).toMatchObject({ rule: 'bait', counted: [last(seen)] });
    expect(judge(AUTOMOD_DEFAULTS, seen, last(seen))).toBeNull();
  });
});

describe('what is exempt', () => {
  const settings = { ...AUTOMOD_DEFAULTS, exemptRoleIds: ['500'], exemptChannelIds: ['600'] };
  const message = { channelId: '1', threadParentId: null, categoryId: null, authorRoleIds: ['501'] };

  it.each([
    ['an exempt role', { authorRoleIds: ['501', '500'] }],
    ['roles nobody knows', { authorRoleIds: null }],
    ['an exempt channel', { channelId: '600' }],
    ['a thread of an exempt channel', { threadParentId: '600' }],
    ['a channel of an exempt category', { categoryId: '600' }],
  ])('spares %s', (_, extra) => {
    expect(isExempt(settings, { ...message, ...extra })).toBe(true);
    expect(isExempt(settings, message)).toBe(false);
  });
});
