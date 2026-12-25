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

  it('punishes a post in the bait although the window of a flood is open', async () => {
    const { state, post } = setUp({
      settings: async () => ({ ...settings, flood: { level: 'strict', action: 'delete', mute: '10m' } }),
    });
    for (let index = 0; index < 5; index += 1) await post();

    await post(BAIT);

    expect(state.punished).toMatchObject([{ rule: 'automod.bait' }]);
  });

  it('keeps whom it punished in one server through a raid on another', async () => {
    const { state, stage, message, post } = setUp();
    const other = '1300000000000000099';
    await post(BAIT);

    for (let index = 0; index <= 20_000; index += 1) {
      await stage.check(message(BAIT, String(1_300_000_000_000_100_000n + BigInt(index)), other));
    }
    await post(BAIT);

    expect(state.punished).toHaveLength(1);
  });

  it('records what it deleted although the audit cannot be written', async () => {
    const { post } = setUp({
      punishByRule: async () => ({ ok: false, error: 'discord_unavailable' }),
      audit: () => Promise.reject(new Error('no database')),
    });

    expect(await post(BAIT)).toMatchObject({ rule: 'automod.bait', messages: { length: 1 } });
  });

  it('only deletes what is written in a thread under the bait, and audits it once', async () => {
    const { state, stage, message } = setUp();
    const inThread = async () => (await stage.check({ ...message(OTHER), threadParentId: BAIT }))?.();

    await inThread();
    await inThread();

    expect(state.punished).toEqual([]);
    expect(state.deleted).toMatchObject([{ channelId: OTHER }, { channelId: OTHER }]);
    expect(state.audited).toEqual(['automod.bait']);
  });

  it('judges a thread under the bait by the other rules, and still punishes a post in the bait', async () => {
    const { state, stage, message, post } = setUp();
    for (let index = 0; index < 5; index += 1) {
      await (await stage.check({ ...message(OTHER), threadParentId: BAIT }))?.();
    }

    await post(BAIT);

    expect(state.punished).toMatchObject([{ rule: 'automod.flood' }, { rule: 'automod.bait' }]);
  });

  it('judges again a member whose action found no room', async () => {
    const { state, stage, message, post } = setUp();
    const action = await stage.check(message(BAIT));
    action?.dropped?.();

    await post(BAIT);

    expect(state.punished).toHaveLength(1);
  });

  it('starts a new batch of follow-ups after one that found no room', async () => {
    const { stage, message, post } = setUp();
    await post(BAIT);
    (await stage.check(message()))?.dropped?.();

    expect(await stage.check(message())).toBeTypeOf('function');
  });

  it('counts a message delivered again once', async () => {
    const { state, stage, message } = setUp();
    const same = message();

    for (let index = 0; index < 5; index += 1) await (await stage.check(same))?.();

    expect(state.punished).toEqual([]);
  });

  it('keeps nothing of the message to read once its action is queued', async () => {
    const { state, stage, message } = setUp();
    let queued = false;
    const watched = new Proxy(message(BAIT), {
      get(target, name) {
        if (queued) throw new Error(`the action reads ${String(name)} of the message`);
        return Reflect.get(target, name) as unknown;
      },
    });
    // The promise of `check` looks for `then` on what it answers with, never on the message.
    const action = await stage.check(watched);
    queued = true;

    await action?.();

    expect(state.punished).toHaveLength(1);
  });

  it('spares an exempt channel also from the bait rule', async () => {
    const { post, state } = setUp({ settings: async () => ({ ...settings, exemptChannelIds: [BAIT] }) });

    await post(BAIT);

    expect([state.punished, state.deleted]).toEqual([[], []]);
  });

  it.each(['', 'ok', '    kkkk    '])('never counts %j as repeated', async (content) => {
    const { state, stage, message } = setUp({
      settings: async () => ({ ...AUTOMOD_DEFAULTS, repeated: { level: 'strict', action: 'mute', mute: '10m' } }),
    });

    for (let index = 0; index < 3; index += 1) await (await stage.check({ ...message(), content }))?.();

    expect(state.punished).toEqual([]);
  });

  it('tells staff of a bait that an exempt category covers, and not of an exempt member', async () => {
    const category = '1300000000000000007';
    const { state, stage, message } = setUp({
      settings: async () => ({ ...settings, exemptChannelIds: [category], exemptRoleIds: ['1'] }),
    });

    await stage.check({ ...message(BAIT), authorRoleIds: ['1'] });
    expect(state.told).toHaveLength(0);
    await stage.check({ ...message(BAIT), categoryId: category });

    expect(state.told).toMatchObject([{ problem: 'bait_unqualified', channelId: BAIT }]);
  });

  it('keeps the open window when the post goes to a bait that no longer qualifies', async () => {
    const { state, stage, message } = setUp({
      settings: async () => ({ ...settings, flood: { ...settings.flood, level: 'off' }, repeated: { level: 'strict', action: 'delete', mute: '10m' } }),
      baitQualifies: async () => false,
    });
    const say = async (content: string, channelId = CHANNEL) =>
      (await stage.check({ ...message(channelId), content }))?.();
    for (let index = 0; index < 3; index += 1) await say('the same text');

    await say('some other text', BAIT);
    await say('the same text');

    expect(state.audited).toEqual(['automod.repeated']);
    expect(state.deleted.map(({ ids }) => ids.length)).toEqual([3, 1, 1]);
  });

  it('forgets who triggered once their window is over, and the server with them', async () => {
    const { state, stage, message, post } = setUp();
    await post(BAIT);
    await post(BAIT, '1300000000000000098', '1300000000000000099');
    expect(stage.remembered()).toEqual({ servers: 2, members: 2 });

    state.time += 10 * LATE_MS;
    await stage.check(message());

    expect(stage.remembered()).toEqual({ servers: 0, members: 0 });
  });

  it('judges again a member whose staff could not be read', async () => {
    let reads = 0;
    const { state, post } = setUp({
      isStaff: async () => {
        if ((reads += 1) === 1) throw new Error('no database');
        return false;
      },
    });

    await expect(post(BAIT)).rejects.toThrow('no database');
    await post(BAIT);

    expect(state.punished).toHaveLength(1);
  });
});
