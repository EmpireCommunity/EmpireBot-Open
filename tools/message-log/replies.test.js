// The largest replies of the log fit what Discord takes, in both languages, with the shipped catalogs.
import { describe, expect, it } from 'vitest';

import { createRenderer } from '../../packages/gateway/src/render.js';
import { createTranslator, readCatalogs, sharedCatalogDirectory } from '../../packages/i18n/src/index.js';
import { messageLogManifest } from '../../packages/modules/src/message-log/index.js';
import { listMessage, settingsMessage, shownMessage } from '../../packages/modules/src/message-log/messages.js';

const translator = createTranslator(readCatalogs([sharedCatalogDirectory]));
const renderer = createRenderer(translator, 'message-log', (action) =>
  messageLogManifest.components.find((component) => component.action === action),
);
const ID = '1300000000000000001';
const AT = new Date('2026-01-02T03:04:05Z');
const listed = { messageId: ID, channelId: ID, authorId: ID, editedAt: AT, deletedAt: AT };
// Each character doubles when escaped.
const text = '*'.repeat(4000);

const view = {
  revision: 3,
  settings: {
    privacyPolicyUrl: `https://example.org/${'a'.repeat(180)}`,
    noticeChannelId: ID,
    ignoredChannelIds: [ID],
  },
  retentionDays: 30,
  messageContent: false,
  hidden: Array.from({ length: 30 }, () => ID),
  present: new Set([ID]),
  noticeSeenByAll: true,
};

describe.each(['en', 'pt-BR'])('the replies of the message log in %s', (locale) => {
  /** @param {Parameters<typeof renderer.message>[0]} spec */
  const render = (spec) => renderer.message(spec, { locale, gender: null });

  it.each([
    [
      'a message with every version and mark',
      shownMessage({
        ...listed,
        postedAt: AT,
        removedByRule: 'automod.flood',
        content: text,
        attachments: 10,
        stickers: 3,
        forwarded: true,
        versions: Array.from({ length: 10 }, () => ({ content: text, replacedAt: AT.toISOString() })),
      }),
    ],
    ['a full page', listMessage(1_000_000, Array.from({ length: 10 }, () => listed), 100_000)],
    ['the settings', settingsMessage(view, 'errors.stale_revision')],
    ['an empty list', listMessage(0, [], 1)],
  ])('fit one message for %s', (_, spec) => {
    // The renderer refuses a longer one.
    const { content } = render(spec);

    expect(content.length).toBeLessThanOrEqual(2000);
    // No placeholder left unfilled.
    expect(content).not.toMatch(/[{}]/);
  });

  it('give the policy address as it is', () => {
    const url = 'https://example.org/privacy_policy/a-b?v=1_2';

    const { content } = render(settingsMessage({ ...view, settings: { ...view.settings, privacyPolicyUrl: url } }));

    expect(content).toContain(url);
  });
});

describe.each(['en', 'pt-BR'])('the lines the log posts in %s', (locale) => {
  const params = { channel: ID, message: ID, count: 2, member: ID, url: 'https://example.org' };

  it.each([
    'message-log.notice.edited',
    'message-log.notice.deleted',
    'message-log.notice.more',
    'message-log.notice.hidden',
    'message-log.notice.bulk',
    'message-log.notice.lost',
    'message-log.alerts.limit',
    'message-log.alerts.notices',
    'core.data.policy',
  ])('fill %s', (key) => {
    expect(translator.translate(locale, key, params)).not.toMatch(/[{}]/);
  });
});
