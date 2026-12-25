import { describe, expect, it } from 'vitest';

import { baitProblem } from './bait.js';
import { AUTOMOD_DEFAULTS, type AutomodSettings } from './rules.js';
import { type AutomodPatch, createAutomodSetup, punishmentCapabilities } from './setup.js';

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

describe('an exemption taken from under a ban', () => {
  it('asks for the right to ban', () => {
    const banning: AutomodSettings = {
      ...AUTOMOD_DEFAULTS,
      bait: { ...AUTOMOD_DEFAULTS.bait, channelId: BAIT, action: 'ban' },
      exemptRoleIds: ['1'],
      exemptChannelIds: ['2'],
    };

    expect(change({ exemptRoleIds: [] }, banning)).toEqual(['moderation.ban']);
    expect(change({ exemptChannelIds: [] }, banning)).toEqual(['moderation.ban']);
    expect(change({ exemptRoleIds: ['1', '3'] }, banning)).toEqual([]);
  });
});

describe('the bait channel', () => {
  const facts = {
    type: 0,
    lastMessageId: at(NOW - 90_000_000),
    systemChannelId: '1',
    rulesChannelId: '2',
    hasThreads: false,
    botMayAct: true,
  };
  const context = { alertChannelId: '3', exemptChannelIds: ['4'], now: NOW, choosing: true };

  it.each([
    ['busy', { ...facts, lastMessageId: at(NOW - 3_600_000) }, BAIT],
    ['system', facts, '1'],
    ['rules', facts, '2'],
    ['alert', facts, '3'],
    ['exempt', facts, '4'],
    ['threads', { ...facts, hasThreads: true }, BAIT],
    ['not_text', { ...facts, type: 4 }, BAIT],
    ['permissions', { ...facts, botMayAct: false }, BAIT],
    [null, facts, BAIT],
  ])('is refused as %s', (problem, of, channelId) => {
    expect(baitProblem(channelId, of, context)).toBe(problem);
  });

  it('stays the bait when somebody opens a thread in it later', () => {
    const later = { alertChannelId: '3', exemptChannelIds: ['4'] };

    expect(baitProblem(BAIT, { ...facts, hasThreads: true }, later)).toBeNull();
  });
});

describe('saving the settings', () => {
  const GUILD = '1300000000000000001';
  const staff = {
    actor: { kind: 'member', userId: '1300000000000000002' },
    interaction: { actorRoleIds: [], actorPermissions: 0n, threadParentId: null },
  } as unknown as Parameters<ReturnType<typeof createAutomodSetup>['resumeBans']>[0]['staff'];

  function setUp(refused: readonly string[] = [], stored: AutomodSettings = AUTOMOD_DEFAULTS) {
    const done = { written: [] as unknown[], resumed: 0 };
    let lastMessageId: string | null = null;
    const noticePosted = () => (lastMessageId = at(Date.now()));
    const setup = createAutomodSetup({
      // A server with no role and no channel left.
      pool: { query: async (sql: string) => ({ rows: sql.includes('guild_role') ? [{ roles: [], botRoleIds: [] }] : [] }) } as never,
      configuration: {
        isModuleEnabled: async () => true,
        viewSettings: async () => ({ ok: true, revision: 3, value: { ...stored } }),
        writeSettings: async ({ value, after }) => {
          done.written.push(value);
          done.resumed += after ? 1 : 0;
          return { ok: true, revision: 4 };
        },
      },
      authorize: (async ({ capability }: { capability: string }) =>
        refused.includes(capability) ? { allowed: false, reasonKey: 'errors.denied' } : { allowed: true }) as never,
      resumeRuleBans: async () => ((done.resumed += 1), { ok: true }),
      channels: async () => [],
      channelFacts: async () => ({
        type: 0,
        lastMessageId,
        categoryId: '1300000000000000007',
        systemChannelId: null,
        rulesChannelId: null,
        hasThreads: false,
        botMayAct: true,
      }),
      missingPermissions: () => [],
      botUserId: () => '1300000000000000009',
      sensitive: [],
      messageContent: true,
    });
    const save = (patch: AutomodPatch, revision = 3, confirmed = false) =>
      setup.save({ guildId: GUILD, staff, patch, revision, confirmed });
    return { done, save, noticePosted };
  }

  it('writes no ban of who may not ban, and no stale change', async () => {
    const { done, save } = setUp(['moderation.ban']);

    expect(await save({ bait: { action: 'ban' } })).toMatchObject({ ok: false, reasonKey: 'errors.denied' });
    expect(await save({ flood: { level: 'normal' } }, 2)).toMatchObject({ reasonKey: 'errors.stale_revision' });
    expect(done).toEqual({ written: [], resumed: 0 });
  });

  it('asks for a yes before a channel becomes the bait', async () => {
    const { done, save, noticePosted } = setUp();

    expect(await save({ bait: { channelId: BAIT } })).toMatchObject({
      reasonKey: 'automod.settings.errors.confirm_bait',
    });
    expect(done.written).toEqual([]);
    // The notice the screen asked for does not make the channel busy.
    noticePosted();
    expect(await save({ bait: { channelId: BAIT } }, 3, true)).toEqual({ ok: true });
  });

  it('records who saved a ban, and nobody for a mute', async () => {
    const { done, save } = setUp();

    await save({ flood: { level: 'normal' } });
    expect(done.resumed).toBe(0);
    await save({ bait: { action: 'ban' } });
    expect(done.resumed).toBe(1);
  });

  it('refuses to exempt the category of the bait', async () => {
    const baited = { ...AUTOMOD_DEFAULTS, bait: { ...AUTOMOD_DEFAULTS.bait, channelId: BAIT } };
    const { done, save } = setUp([], baited);

    expect(await save({ exemptChannelIds: ['1300000000000000007'] })).toMatchObject({
      reasonKey: 'automod.settings.errors.bait_exempt',
    });
    expect(done.written).toEqual([]);
  });

  it('does not ask for the ban to drop an exemption of what is gone', async () => {
    const banning: AutomodSettings = {
      ...AUTOMOD_DEFAULTS,
      bait: { ...AUTOMOD_DEFAULTS.bait, channelId: BAIT, action: 'ban' },
      exemptRoleIds: ['1300000000000000042'],
    };
    const { done, save } = setUp(['moderation.ban'], banning);

    expect(await save({ exemptRoleIds: [] })).toEqual({ ok: true });
    expect(done.written).toHaveLength(1);
  });

  it('says why bans were not started again', async () => {
    const setup = createAutomodSetup({
      resumeRuleBans: async () => ({ ok: false, error: 'not_allowed', reasonKey: 'errors.denied' }),
    } as never);

    expect(await setup.resumeBans({ guildId: GUILD, staff })).toEqual({ ok: false, reasonKey: 'errors.denied' });
  });
});
