import type { ModerationStaffPort, StaffNotice } from '@empirecommunity/bot-contracts';
import { loadAlertDestination, type Pool } from '@empirecommunity/bot-db';

import { errorSummary, type Logger } from '../logger.js';
import type { AlertLine } from './classify.js';
import type { Posted } from './suspensions.js';

/**
 * What moderation tells staff about temporary bans and punishments by a rule (docs/contracts/moderation.md, "Telling
 * staff"), on the route of the change alerts and apart from their volume: it neither counts for their summary nor closes
 * their window.
 */

/** Lines a server gets in one alert window; past them, a count. */
const LINES = 20;

export interface StaffNoticeOptions {
  readonly pool: Pool;
  readonly logger: Logger;
  readonly windowMinutes: number;
  readonly now?: () => number;
  /** To the channel or to the owner. Never rejects; `refused` is an answer no retry changes. */
  readonly send: (
    guildId: string,
    to: { channelId: string } | { ownerId: string },
    lines: readonly AlertLine[],
  ) => Promise<Posted>;
}

interface Window {
  readonly until: number;
  lines: number;
  /** A message did not arrive: nothing more is tried until the window ends. */
  failed: boolean;
  /** Why the channel did not take one: it is not asked again in this window, as a refused request counts against us. */
  channel?: Exclude<Posted, 'sent'>;
}

type Refused = Exclude<Posted, 'sent'>;
type Destination = { readonly channelId: string | null; readonly ownerId: string };

/**
 * The channel, else the owner. 'refused' when neither ever will take it. `before` is why the channel did not take an
 * earlier one, and `channel` why it did not take this one.
 */
export async function channelElseOwner(
  send: (to: { channelId: string } | { ownerId: string }) => Promise<Posted>,
  { channelId, ownerId }: Destination,
  before?: Refused,
): Promise<{ readonly posted: Posted; readonly channel?: Refused }> {
  const channel = channelId === null ? 'refused' : (before ?? (await send({ channelId })));
  if (channel === 'sent') return { posted: channel };
  const owner = await send({ ownerId });
  const posted = owner === 'sent' ? owner : channel === 'refused' && owner === 'refused' ? 'refused' : 'failed';
  return { posted, ...(channelId !== null && { channel }) };
}

function lineOf(notice: StaffNotice): AlertLine {
  if (notice.problem === 'bans_stopped') {
    return { key: 'moderation.alerts.bans_stopped', params: { rule: notice.rule } };
  }
  if (notice.problem === 'over_limit') {
    return { key: 'moderation.alerts.over_limit', params: { rule: notice.rule, member: notice.memberId } };
  }
  const { problem, number, memberId } = notice;
  if (memberId === null) return { key: `moderation.alerts.${problem}_erased`, params: { number } };
  const rule = 'rule' in notice ? { rule: notice.rule } : {};
  return { key: `moderation.alerts.${problem}`, params: { number, member: memberId, ...rule } };
}

// What rules did has its own lines of a window, so that it never crowds out a ban that was not lifted, and the stop of
// automatic bans its own again: it is told once, and never only counted.
function windowOf(guildId: string, notices: readonly StaffNotice[]) {
  if (notices.some(({ problem }) => problem === 'bans_stopped')) return `${guildId}:stopped`;
  return `${guildId}:${notices.some((notice) => 'rule' in notice) ? 'rules' : 'bans'}`;
}

export function createStaffNotices(options: StaffNoticeOptions): ModerationStaffPort {
  const { pool, logger, windowMinutes, now = Date.now, send } = options;
  // Kept in memory: after a restart a server starts a window anew.
  const windows = new Map<string, Window>();

  async function post(
    guildId: string,
    window: Window,
    lines: readonly AlertLine[],
    ownerToo: boolean,
  ): Promise<Posted> {
    const destination = await loadAlertDestination(pool, guildId);
    if (!destination) return 'failed';
    const { posted, channel } = await channelElseOwner(
      (to) => send(guildId, to, lines),
      destination,
      window.channel,
    );
    if (channel) window.channel = channel;
    // Told in the channel: the owner hears of this one by direct message as well.
    else if (ownerToo && destination.channelId !== null && posted === 'sent') {
      await send(guildId, { ownerId: destination.ownerId }, lines);
    }
    return posted;
  }

  return {
    async tell(guildId, notices) {
      const time = now();
      const key = windowOf(guildId, notices);
      let window = windows.get(key);
      if (!window || time >= window.until) {
        window = { until: time + windowMinutes * 60_000, lines: 0, failed: false };
        windows.set(key, window);
      }
      if (window.failed) return false;
      const shown = notices.slice(0, Math.max(0, LINES - window.lines));
      const rest = notices.length - shown.length;
      // Taken before the post: notices told at once never pass the cap together.
      window.lines += shown.length;
      const counted = key.endsWith(':rules') ? 'more_actions' : 'more';
      const more = rest > 0 ? [{ key: `moderation.alerts.${counted}`, params: { count: rest } }] : [];
      try {
        const stopped = notices.some(({ problem }) => problem === 'bans_stopped');
        const posted = await post(guildId, window, [...shown.map(lineOf), ...more], stopped);
        if (posted === 'failed') {
          window.failed = true;
          return false;
        }
        // Counted as told: a retry every run would never get through.
        if (posted === 'refused') logger.warn('alerts.refused', { guildId, count: notices.length });
        return true;
      } catch (error) {
        logger.warn('alerts.failed', { guildId, ...errorSummary(error) });
        window.failed = true;
        return false;
      }
    },
  };
}
