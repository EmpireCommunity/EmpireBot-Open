import { describe, expect, it } from 'vitest';

import type { CallResult, GuardedMessage, StaffNotice } from '@empirecommunity/bot-contracts';

import type { RulePunishment } from '../moderation/rule.js';
import { AUTOMOD_DEFAULTS, type AutomodSettings } from './rules.js';
import { type AutomodDependencies, createAutomodStage, DELETE_LIMITS, LATE_MS, REFUSED_CHANNEL_MS } from './stage.js';

const GUILD = '1300000000000000001';
const MEMBER = '1300000000000000002';
const CHANNEL = '1300000000000000003';
const OTHER = '1300000000000000004';
const BAIT = '1300000000000000005';

const settings: AutomodSettings = {
  ...AUTOMOD_DEFAULTS,
  flood: { level: 'strict', action: 'mute', mute: '10m' },
  bait: { ...AUTOMOD_DEFAULTS.bait, channelId: BAIT, action: 'ban' },
};

function setUp(extra: Partial<AutomodDependencies> = {}) {
  const state = {
    time: 1_700_000_000_000,
    deleted: [] as { channelId: string; ids: readonly string[] }[],
    punished: [] as RulePunishment[],
    told: [] as StaffNotice[],
    audited: [] as string[],
    answer: 'done' as CallResult,
    staff: new Set<string>(),
    slept: 0,
  };
  const stage = createAutomodStage({
    settings: async () => settings,
    isStaff: async (_, userId) => state.staff.has(userId),
    punishByRule: async (request) => {
      state.punished.push(request);
      return { ok: true, number: 1, state: 'applied', messageSent: true, kind: request.kind };
    },
    deleteMessages: async (_, channelId, ids) => {
      state.deleted.push({ channelId, ids });
      return state.answer;
    },
    baitQualifies: async () => true,
    staff: { tell: async (_, notices) => (state.told.push(...notices), true) },
    reason: async (_, rule) => `reason of ${rule}`,
    notice: () => ({ key: 'told' }),
    audit: async (_, rule) => void state.audited.push(rule),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {} },
    windowMinutes: 10,
    now: () => state.time,
    sleep: async (ms) => {
      state.slept += ms;
      state.time += ms;
    },
    ...extra,
  });

  let posted = 0;
  const message = (channelId = CHANNEL, authorId = MEMBER, guildId = GUILD): GuardedMessage => ({
    guildId,
    messageId: String(1_300_000_000_000_001_000n + BigInt((posted += 1))),
    channelId,
    threadParentId: null,
    categoryId: null,
    authorId,
    authorRoleIds: [],
    postedAt: state.time,
    content: 'some text',
  });
  // Posts and runs what the queue would.
  const post = async (...of: Parameters<typeof message>) => {
    const action = await stage.check(message(...of));
    return action?.();
  };
  return { state, stage, message, post };
}

describe('the stage of automod', () => {
  it('deletes what a flood counted, one request a channel, punishes once, and then only deletes', async () => {
    const { state, post } = setUp();
    for (const channel of [CHANNEL, CHANNEL, OTHER, CHANNEL]) expect(await post(channel)).toBeUndefined();

    const acted = await post(CHANNEL);

    expect(state.deleted.map(({ channelId, ids }) => [channelId, ids.length])).toEqual([
      [CHANNEL, 4],
      [OTHER, 1],
    ]);
    expect(acted).toMatchObject({ rule: 'automod.flood', messages: { length: 5 } });
    expect(state.punished).toMatchObject([{ rule: 'automod.flood', kind: 'mute', durationSeconds: 600 }]);
    await post(CHANNEL);
    expect([state.punished.length, state.deleted.at(-1)?.ids.length, state.audited]).toEqual([1, 1, []]);
  });

  it('gathers what follows into one request', async () => {
    const { state, stage, message, post } = setUp();
    await post(BAIT);

    const first = await stage.check(message(CHANNEL));
    const second = await stage.check(message(CHANNEL));
    await first?.();

    expect([second, state.deleted.at(-1)?.ids.length, state.punished.length]).toEqual([null, 2, 1]);
  });

  it('bans from the bait with an end, and deletes the last day of the member', async () => {
    const { state, post } = setUp();

    await post(BAIT);

    expect(state.punished).toMatchObject([
      { rule: 'automod.bait', kind: 'ban', durationSeconds: 604_800, deleteMessageSeconds: 86_400 },
    ]);
  });

  it('drops an action that starts more than a minute after its message', async () => {
    const { state, stage, message } = setUp();
    const action = await stage.check(message(BAIT));
    state.time += LATE_MS + 1000;

    await expect(action?.()).rejects.toMatchObject({ name: 'LateAction' });
    expect([state.deleted, state.punished]).toEqual([[], []]);
  });

  it('acts on nobody of the staff, also with more messages while that is being asked', async () => {
    const { state, stage, message } = setUp();
    state.staff.add(MEMBER);

    const both = await Promise.all([stage.check(message(BAIT)), stage.check(message(CHANNEL))]);

    expect(both).toEqual([null, null]);
  });

  it('leaves a channel that refused a delete alone for ten minutes, and tells staff once', async () => {
    const { state, post } = setUp();
    state.answer = 'refused';

    await post(BAIT);
    await post(BAIT);
    expect(state.deleted).toHaveLength(1);
    expect(state.told).toMatchObject([{ problem: 'missing_permission', rule: 'automod.bait' }]);

    state.time += REFUSED_CHANNEL_MS;
    await post(BAIT);
    expect(state.deleted).toHaveLength(2);
  });

  it('sends a server no more deletes a second than its share, and makes the rest wait', async () => {
    const { state, post } = setUp();

    for (let index = 0; index <= DELETE_LIMITS.perServer; index += 1) {
      await post(BAIT, String(1_300_000_000_000_002_000n + BigInt(index)));
    }

    expect([state.deleted.length, state.slept > 0]).toEqual([DELETE_LIMITS.perServer + 1, true]);
  });

  it('does nothing in a bait that stopped being one, and tells staff', async () => {
    const { state, post } = setUp({ baitQualifies: async () => false });

    expect(await post(BAIT)).toBeUndefined();
    expect([state.punished, state.deleted]).toEqual([[], []]);
    expect(state.told).toEqual([{ problem: 'bait_unqualified', rule: 'automod.bait', channelId: BAIT }]);
  });

  it.each<[string, AutomodDependencies['punishByRule'], string[], number]>([
    ['cannot', async () => ({ ok: false, error: 'bot_cannot' }) as const, ['missing_permission'], 1],
    ['is answered that one is open', async () => ({ ok: false, error: 'already', caseNumber: 1 }) as const, [], 0],
    ['fails', () => Promise.reject(new Error('no database')), [], 1],
  ])('deletes also when the punishment %s', async (_, punishByRule, alerts, audits) => {
    const { state, post } = setUp({ punishByRule });

    await post(BAIT);

    expect([state.deleted.length, state.audited.length]).toEqual([1, audits]);
    expect(state.told.map(({ problem }) => problem)).toEqual(alerts);
  });

  it('only deletes where the rule says so, and audits it', async () => {
    const only: AutomodSettings = { ...settings, repeated: { level: 'strict', action: 'delete', mute: '10m' } };
    const { state, post } = setUp({
      settings: async () => ({ ...only, flood: { ...only.flood, level: 'off' }, bait: AUTOMOD_DEFAULTS.bait }),
    });

    for (let index = 0; index < 3; index += 1) await post();

    expect([state.punished, state.deleted.at(-1)?.ids.length]).toEqual([[], 3]);
    expect(state.audited).toEqual(['automod.repeated']);
  });

  it('counts a flood in a bait that stopped being one as any other', async () => {
    const { state, post } = setUp({ baitQualifies: async () => false });

    for (let index = 0; index < 5; index += 1) await post(BAIT);

    expect(state.punished).toMatchObject([{ rule: 'automod.flood' }]);
  });

  it('drops follow-ups that start late, and does nothing while the settings cannot be read', async () => {
    const { state, stage, message, post } = setUp();
    await post(BAIT);
    const follow = await stage.check(message());
    state.time += LATE_MS + 1000;

    await expect(follow?.()).rejects.toMatchObject({ name: 'LateAction' });
    expect(await setUp({ settings: async () => null }).post(BAIT)).toBeUndefined();
    stage.stop();
  });
});
