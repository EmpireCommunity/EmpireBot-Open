import type { LogViewPort } from '@empirecommunity/bot-contracts';
import { type AlertLine, errorSummary, type Logger } from '@empirecommunity/bot-core';
import type { LogChange } from '@empirecommunity/bot-db';

import { everyoneSees, isSkipped, type Skipped } from './access.js';

/**
 * The notice channel (docs/contracts/messages.md, "Notice channel"): which messages changed, never who wrote them or
 * what they said. Kept in memory: a restart loses what waited.
 */

export const NOTICE_EVERY_MS = 10_000;
export const NOTICE_LINES = 20;
const READ_MS = 10_000;

interface Waiting {
  /** The first changes, one line each where the channel allows it. */
  changes: LogChange[];
  /** Past the lines of a message. */
  more: number;
  bulk: number;
  lost: number;
}

export interface NoticeOptions {
  readonly view: LogViewPort;
  /** Where a server wants its notices, or null when it wants none or the module is off. */
  readonly settingsOf: (guildId: string) => Promise<Skipped | null>;
  /** One message of these lines in a channel, mentioning nobody. */
  readonly post: (guildId: string, channelId: string, lines: readonly AlertLine[]) => Promise<void>;
  readonly logger: Logger;
}

export function createNotices({ view, settingsOf, post, logger }: NoticeOptions) {
  const waiting = new Map<string, Waiting>();
  let sending: Promise<void> | null = null;

  const of = (guildId: string): Waiting => {
    const found = waiting.get(guildId) ?? { changes: [], more: 0, bulk: 0, lost: 0 };
    waiting.set(guildId, found);
    return found;
  };

  async function send(guildId: string, { changes, more, bulk, lost }: Waiting): Promise<void> {
    const settings = await settingsOf(guildId);
    if (!settings?.noticeChannelId) return;
    const { noticeChannelId } = settings;
    const now = await view.view(guildId, AbortSignal.timeout(READ_MS));
    // Never a channel of elsewhere, whatever is stored.
    if (!now.channels.some(({ channelId }) => channelId === noticeChannelId)) return;
    const lines: AlertLine[] = [];
    let hidden = 0;
    for (const { channelId, parentChannelId, messageId, kind } of changes) {
      // What was ignored since is not told at all.
      if (isSkipped(now, settings, channelId, parentChannelId)) continue;
      if (!everyoneSees(now, guildId, parentChannelId ?? channelId)) hidden += 1;
      else lines.push({ key: `message-log.notice.${kind}`, params: { channel: channelId, message: messageId } });
    }
    for (const [name, count] of [['more', more], ['hidden', hidden], ['bulk', bulk], ['lost', lost]] as const) {
      if (count > 0) lines.push({ key: `message-log.notice.${name}`, params: { count } });
    }
    if (lines.length > 0) await post(guildId, noticeChannelId, lines);
  }

  async function round(): Promise<void> {
    const taken = [...waiting];
    waiting.clear();
    await Promise.all(
      taken.map(([guildId, what]) =>
        send(guildId, what).catch((error: unknown) =>
          logger.warn('message_log.notice_failed', { guildId, ...errorSummary(error) }),
        ),
      ),
    );
  }

  const flush = (): Promise<void> =>
    (sending ??= round().finally(() => {
      sending = null;
    }));

  const timer = setInterval(() => void flush(), NOTICE_EVERY_MS).unref();

  return {
    add(changes: readonly LogChange[]): void {
      for (const change of changes) {
        const held = of(change.guildId);
        if (change.bulk) held.bulk += 1;
        else if (held.changes.length < NOTICE_LINES) held.changes.push(change);
        else held.more += 1;
      }
    },
    lost(guildId: string, count: number): void {
      of(guildId).lost += count;
    },
    flush,
    stop: () => clearInterval(timer),
  };
}
