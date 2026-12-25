import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import type { ComponentContext, MessageSpec } from '@empirecommunity/bot-contracts';
import { automodBotPart, screenOf } from '@empirecommunity/bot-modules/automod/bot';
import { describe, expect, it } from 'vitest';

import { catalogTrees } from './modules.js';

const BAIT = '1300000000000000005';
const ids = Array.from({ length: 25 }, (_, index) => String(1_300_000_000_000_001_000n + BigInt(index)));

type View = Parameters<typeof screenOf>[0];
const view = (channelId: string | null, level: 'off' | 'normal', action: 'mute' | 'ban'): View => ({
  revision: 2_147_483_647,
  settings: {
    flood: { level, action: 'mute', mute: '10m' },
    repeated: { level, action: 'delete', mute: '1w' },
    bait: { channelId, action, mute: '1d', ban: '30d' },
    exemptRoleIds: ids,
    exemptChannelIds: ids,
  },
  roleIds: ids,
  channelIds: ids,
  staffRoleIds: ids,
  hiddenChannelIds: ids,
  baitShown: channelId,
  missingPermissions: ['ViewChannel', 'ManageMessages', 'ModerateMembers', 'BanMembers'],
  moderationOn: false,
  messageContent: false,
  bansStopped: channelId !== null,
});

describe('the screens of automod', () => {
  it('have every text in both languages and fit in the rows of a message', () => {
    const missing: string[] = [];
    const translator = createTranslator(readCatalogs(catalogTrees), (key) => missing.push(key));
    const views = [view(null, 'off', 'mute'), view(BAIT, 'normal', 'ban')];
    for (const one of views) {
      for (const section of ['home', 'flood', 'repeated', 'bait', 'exempt'] as const) {
        const { key, lines = [], buttons = [], selects = [] } = screenOf(one, section);
        const texts = [
          { key, params: {} },
          ...lines,
          ...buttons.map(({ labelKey }) => ({ key: labelKey, params: {} })),
          ...selects.map(({ placeholderKey }) => ({ key: placeholderKey, params: {} })),
          ...selects.flatMap((select) =>
            select.kind === 'string'
              ? select.options.map((option) =>
                  'labelKey' in option ? { key: option.labelKey, params: option.params } : { key, params: {} },
                )
              : [],
          ),
        ];
        for (const locale of ['en', 'pt-BR']) {
          for (const text of texts) translator.translate(locale, text.key, text.params);
        }
        expect(selects.length + (buttons.length > 0 ? 1 : 0)).toBeLessThanOrEqual(5);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('the yes a bait asks for', () => {
  it.each([
    ['nine minutes later', 9, 'the asker', 2],
    ['eleven minutes later', 11, 'the asker', 1],
    ['in another server', 0, 'elsewhere', 1],
  ])('given %s is taken or not', async (_, minutes, who, saves) => {
    let time = 0;
    let saved = 0;
    const shown: MessageSpec[] = [];
    const part = automodBotPart({
      setup: {
        view: async () => ({ ok: false, reasonKey: 'errors.denied' }),
        save: async () => ((saved += 1), { ok: false, reasonKey: 'automod.settings.errors.confirm_bait' }),
        resumeBans: async () => ({ ok: true }),
      },
      messages: { stage: 'guard', check: async () => null },
      now: () => time,
    });
    const press = (action: string, shortId: string, guildId = '1') =>
      part.components[action]?.({
        guildId,
        channelId: '2',
        actor: { kind: 'member', userId: '3' },
        interaction: {},
        shortId,
        values: [BAIT],
        update: async (spec: MessageSpec) => void shown.push(spec),
        reply: async () => undefined,
      } as unknown as ComponentContext);
    await press('channel', 'bait-1');

    time = minutes * 60_000;
    await press('confirm', shown[0]?.buttons?.[0]?.shortId ?? '', who === 'elsewhere' ? '9' : '1');

    expect(saved).toBe(saves);
  });
});
