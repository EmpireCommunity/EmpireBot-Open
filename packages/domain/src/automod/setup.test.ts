import { describe, expect, it } from 'vitest';

import { baitProblem } from './bait.js';
import { AUTOMOD_DEFAULTS, type AutomodSettings } from './rules.js';
import { punishmentCapabilities } from './setup.js';

const BAIT = '1300000000000000005';
const NOW = Date.parse('2026-01-02T00:00:00Z');
const at = (ms: number) => String((BigInt(ms) - 1_420_070_400_000n) << 22n);

const change = (patch: Partial<AutomodSettings>, from: AutomodSettings = AUTOMOD_DEFAULTS) =>
  punishmentCapabilities(from, { ...from, ...patch });

describe('what a change of the settings asks of who makes it', () => {
  it('asks for the punishment a rule would give, and for nothing that gives none', () => {
    const { flood, bait } = AUTOMOD_DEFAULTS;

    expect(change({ flood: { ...flood, level: 'normal' } })).toEqual(['moderation.mute']);
    expect(change({ bait: { ...bait, channelId: BAIT } })).toEqual(['moderation.mute']);
    expect(change({ bait: { ...bait, action: 'ban' } })).toEqual(['moderation.mute', 'moderation.ban']);
    expect(change({ flood: { ...flood, level: 'normal', action: 'delete' } })).toEqual([]);
    expect(change({ exemptChannelIds: [BAIT] })).toEqual([]);
    const on: AutomodSettings = { ...AUTOMOD_DEFAULTS, flood: { ...flood, level: 'normal' } };
    expect(change({ flood: { ...flood, level: 'off' } }, on)).toEqual([]);
  });
});

describe('the bait channel', () => {
  const facts = {
    type: 0,
    lastMessageId: at(NOW - 90_000_000),
    systemChannelId: '1',
    rulesChannelId: '2',
    hasThreads: false,
  };
  const context = { alertChannelId: '3', exemptChannelIds: ['4'], now: NOW };

  it.each([
    ['busy', { ...facts, lastMessageId: at(NOW - 3_600_000) }, BAIT],
    ['system', facts, '1'],
    ['rules', facts, '2'],
    ['alert', facts, '3'],
    ['exempt', facts, '4'],
    ['threads', { ...facts, hasThreads: true }, BAIT],
    ['not_text', { ...facts, type: 4 }, BAIT],
    [null, facts, BAIT],
  ])('is refused as %s', (problem, of, channelId) => {
    expect(baitProblem(channelId, of, context)).toBe(problem);
  });
});
