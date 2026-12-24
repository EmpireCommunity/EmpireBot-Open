import type { MessageLine, MessageSpec } from '@empirecommunity/bot-contracts';
import { LOG_PAGE_SIZE, type SettingsView } from '@empirecommunity/bot-domain';

import { MAX_IGNORED } from './index.js';

/** What the commands answer. Ids are placed in mentions the reply never pings; texts of members are escaped and cut. */

/** Text channels and announcement channels. */
const NOTICE_TYPES = [0, 5];
/** And what else can be ignored: voice, category, stage, forum and media. */
const IGNORABLE_TYPES = [0, 2, 4, 5, 13, 15, 16];
const HIDDEN_LINES = 10;
/** Shared by the texts of one message, so that all of its versions fit one reply. */
const TEXT_BUDGET = 1300;

const seconds = (at: Date | string | number) => String(Math.floor(new Date(at).getTime() / 1000));

interface Listed {
  readonly messageId: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly editedAt: Date | null;
  readonly deletedAt: Date | null;
}

export function listMessage(total: number, messages: readonly Listed[], page: number): MessageSpec {
  const pages = Math.max(1, Math.ceil(total / LOG_PAGE_SIZE));
  return {
    key: total === 0 ? 'message-log.list.none' : 'message-log.list.header',
    params: { page, pages, total },
    lines: messages.map(({ messageId, channelId, authorId, editedAt, deletedAt }) => ({
      key: `message-log.list.${deletedAt ? 'deleted' : 'edited'}`,
      params: { message: messageId, channel: channelId, author: authorId, at: seconds(deletedAt ?? editedAt ?? 0) },
    })),
  };
}

interface Shown extends Listed {
  readonly postedAt: Date;
  readonly removedByRule: string | null;
  readonly content: string;
  readonly attachments: number;
  readonly stickers: number;
  readonly forwarded: boolean;
  readonly versions: readonly { readonly content: string; readonly replacedAt: string }[];
}

export function shownMessage(message: Shown): MessageSpec {
  const { messageId, channelId, authorId, postedAt, editedAt, deletedAt, removedByRule } = message;
  const max = { text: Math.floor(TEXT_BUDGET / (message.versions.length + 1)) };
  const line = (key: string, params: Record<string, string | number>): MessageLine => ({
    key: `message-log.show.${key}`,
    params,
  });
  return {
    key: 'message-log.show.header',
    params: { message: messageId, channel: channelId, author: authorId, posted: seconds(postedAt) },
    lines: [
      ...(editedAt ? [line('edited', { at: seconds(editedAt) })] : []),
      ...(deletedAt ? [line('deleted', { at: seconds(deletedAt) })] : []),
      ...(removedByRule ? [line('removed', { rule: removedByRule })] : []),
      ...(message.attachments ? [line('attachments', { count: message.attachments })] : []),
      ...(message.stickers ? [line('stickers', { count: message.stickers })] : []),
      ...(message.forwarded ? [line('forwarded', {})] : []),
      ...message.versions.map(({ content, replacedAt }) => ({
        ...line('version', { at: seconds(replacedAt), text: content }),
        max,
      })),
      { ...line('current', { text: message.content }), max },
    ],
  };
}

/** The settings screen: what is set, what is missing and the three controls. */
export function settingsMessage(view: SettingsView, problem?: string): MessageSpec {
  const { revision, settings, retentionDays, messageContent, hidden, present, noticeSeenByAll } = view;
  const { privacyPolicyUrl: url, noticeChannelId, ignoredChannelIds } = settings;
  const shortId = String(revision);
  const lines: MessageLine[] = [
    ...(problem ? [{ key: problem }] : []),
    url ? { key: 'message-log.settings.address', params: { url } } : { key: 'message-log.settings.noAddress' },
    ...(messageContent ? [] : [{ key: 'message-log.settings.noIntent' }]),
    ...(noticeSeenByAll ? [{ key: 'message-log.settings.noticePublic' }] : []),
    ...hidden.slice(0, HIDDEN_LINES).map((channel) => ({ key: 'message-log.settings.hidden', params: { channel } })),
    ...(hidden.length > HIDDEN_LINES
      ? [{ key: 'message-log.settings.hiddenMore', params: { count: hidden.length - HIDDEN_LINES } }]
      : []),
  ];
  const select = { kind: 'channel', shortId, min: 0 } as const;
  return {
    key: 'message-log.settings.screen',
    params: { days: retentionDays },
    lines,
    selects: [
      {
        ...select,
        action: 'notice-channel',
        placeholderKey: 'message-log.settings.pickNotice',
        channelTypes: NOTICE_TYPES,
        selected: noticeChannelId !== null && present.has(noticeChannelId) ? [noticeChannelId] : [],
      },
      {
        ...select,
        action: 'ignored-channels',
        placeholderKey: 'message-log.settings.pickIgnored',
        max: MAX_IGNORED,
        channelTypes: IGNORABLE_TYPES,
        selected: ignoredChannelIds.filter((id) => present.has(id)),
      },
    ],
    buttons: [{ action: 'address', shortId, labelKey: 'message-log.settings.setAddress', style: 'primary' }],
  };
}
