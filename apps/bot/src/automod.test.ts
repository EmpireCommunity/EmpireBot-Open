import type { GuardedMessage, StaffNotice } from '@empirecommunity/bot-contracts';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { composeAutomod } from './automod.js';
import { catalogTrees } from './modules.js';

const GUILD = '1300000000000000001';
const MEMBER = '1300000000000000002';
const CHANNEL = '1300000000000000003';
const BAIT = '1300000000000000005';
const CATEGORY = '1300000000000000007';
const MARKED = 'MARKED text of a member';

/** Everything composed as the bot does it, over fakes that keep what reaches them. */
function compose(exemptChannelIds: string[] = []) {
  const out: unknown[] = [];
  const told: StaffNotice[] = [];
  const keep = (...seen: unknown[]) => void out.push(seen);
  const punishments = [{ ok: false, error: 'discord_unavailable' }, new Error('no database')];
  const automod = composeAutomod({
    pool: { query: async (...query: unknown[]) => (keep(query), { rows: [], rowCount: 0 }) },
    authorizer: { authorize: async () => ({ allowed: true }), isStaff: async () => false },
    configuration: {
      readSettings: async () => ({
        revision: 1,
        value: {
          flood: { level: 'off', action: 'mute', mute: '10m' },
          repeated: { level: 'strict', action: 'mute', mute: '10m' },
          bait: { channelId: BAIT, action: 'mute', mute: '1d', ban: '1w' },
          exemptRoleIds: [],
          exemptChannelIds,
        },
      }),
    },
    moderation: {
      punishByRule: async (request: unknown) => {
        keep(request);
        const answer = punishments.shift() ?? { ok: false, error: 'bot_cannot' };
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    alerts: { staffNotices: { tell: async (_: string, notices: StaffNotice[]) => (told.push(...notices), true) } },
    translator: createTranslator(readCatalogs(catalogTrees)),
    manifests: [],
    messageContent: true,
    windowMinutes: 10,
    logger: { debug: keep, info: keep, warn: keep, error: keep, fatal: keep },
    app: () => ({
      serverLocale: async () => 'en',
      automod: {
        deleteMessages: async (...call: unknown[]) => (keep(call), 'refused'),
        channelFacts: async () => null,
        missingPermissions: () => [],
      },
    }),
  } as unknown as Parameters<typeof composeAutomod>[0]);

  let posted = 0;
  const post = async (channelId: string, { categoryId = null as string | null, authorId = MEMBER } = {}) => {
    const message: GuardedMessage = {
      guildId: GUILD,
      messageId: String(1_300_000_000_000_001_000n + BigInt((posted += 1))),
      channelId,
      threadParentId: null,
      categoryId,
      authorId,
      authorRoleIds: [],
      postedAt: Date.now(),
      content: MARKED,
    };
    if (automod.messages.stage !== 'guard') throw new Error('automod guards');
    const action = await automod.messages.check(message);
    return action ? action() : null;
  };
  return { automod, post, told, seen: () => JSON.stringify([out, told], (_, value) => String(value?.message ?? value)) };
}

describe('automod as the bot composes it', () => {
  it('spares a channel of an exempt category, and tells staff when the bait is in it', async () => {
    const { automod, post, told } = compose([CATEGORY]);

    expect(await post(CHANNEL, { categoryId: CATEGORY })).toBeNull();
    expect(await post(BAIT, { categoryId: CATEGORY })).toBeNull();

    expect(told).toMatchObject([{ problem: 'bait_unqualified', channelId: BAIT }]);
    automod.stop();
  });

  it('keeps the text of a message out of the logs, the audit, the alerts and the punishments', async () => {
    const { automod, post, told, seen } = compose();

    // A bait that no longer exists, then two members who repeat themselves: one punishment refused, one that fails.
    await post(BAIT);
    for (const [channelId, authorId] of [
      [CHANNEL, '1300000000000000011'],
      ['1300000000000000004', '1300000000000000012'],
    ] as const) {
      for (let index = 0; index < 3; index += 1) await post(channelId, { authorId });
    }

    expect(told.map(({ problem }) => problem)).toEqual(['bait_unqualified', 'missing_permission']);
    expect(seen()).toContain('automod.not_punished');
    expect(seen()).toContain('automod.delete');
    expect(seen()).not.toContain('MARKED');
    automod.stop();
  });
});
