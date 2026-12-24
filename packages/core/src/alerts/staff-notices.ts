import type { ModerationStaffPort, StaffNotice } from '@empirecommunity/bot-contracts';
import { loadAlertDestination, loadBanSaver, type Pool } from '@empirecommunity/bot-db';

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
/** The rule that may ban: each of its alerts names who saved that action. */
const BAIT_RULE = 'automod.bait';
/** Automatic punishments are gathered this long into one message (docs/contracts/messages.md, "Alerts"). */
const GATHER_MS = 10_000;

export interface StaffNoticeOptions {
  readonly pool: Pool;
  readonly logger: Logger;
  readonly windowMinutes: number;
  readonly now?: () => number;
  /** Runs `run` after `ms`; a timer that does not keep the process alive when absent. */
  readonly schedule?: (run: () => Promise<unknown>, ms: number) => void;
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
  /** A count of what did not fit was told. */
  counted?: true;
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
  if (notice.problem === 'bait_unqualified') {
    return { key: 'moderation.alerts.bait_unqualified', params: { rule: notice.rule, channel: notice.channelId } };
  }
  if (notice.problem === 'missing_permission') {
    return { key: 'moderation.alerts.missing_permission', params: { rule: notice.rule } };
  }
  if (notice.problem === 'over_limit') {
    return { key: 'moderation.alerts.over_limit', params: { rule: notice.rule, member: notice.memberId } };
  }
  const { problem, number, memberId } = notice;
  if (memberId === null) return { key: `moderation.alerts.${problem}_erased`, params: { number } };
  const rule = 'rule' in notice ? { rule: notice.rule } : {};
  return { key: `moderation.alerts.${problem}`, params: { number, member: memberId, ...rule } };
}

// What rules did has its own lines of a window, so that it never crowds out a ban that was not lifted; a refusal over a
// limit and the stop of automatic bans their own again: each is told once, and never only counted.
function keyOf(guildId: string, notices: readonly StaffNotice[]) {
  if (notices.some(({ problem }) => problem === 'bans_stopped')) return `${guildId}:stopped`;
  if (notices.some(({ problem }) => problem === 'over_limit')) return `${guildId}:limit`;
  if (notices.some(({ problem }) => problem === 'bait_unqualified' || problem === 'missing_permission')) {
    return `${guildId}:rule-problems`;
  }
  return `${guildId}:${notices.some((notice) => 'rule' in notice) ? 'rules' : 'bans'}`;
}

// One for each punishment a rule gave: the only notices that come in numbers, so they are gathered.
const isPunishment = ({ problem }: StaffNotice) =>
  problem === 'punished_ban' || problem === 'punished_mute' || problem === 'unconfirmed';

const later = (run: () => Promise<unknown>, ms: number) => void setTimeout(() => void run(), ms).unref();

export function createStaffNotices(options: StaffNoticeOptions): ModerationStaffPort {
  const { pool, logger, windowMinutes, now = Date.now, schedule = later, send } = options;
  // Both kept in memory: after a restart a server starts a window anew, and what was gathered is not told.
  const windows = new Map<string, Window>();
  // At most the lines of a window are kept for a server; of the others only how many.
  const gathered = new Map<string, { readonly notices: StaffNotice[]; uncounted: number }>();

  function windowFor(key: string): Window {
    const time = now();
    let window = windows.get(key);
    if (!window || time >= window.until) {
      window = { until: time + windowMinutes * 60_000, lines: 0, failed: false };
      windows.set(key, window);
    }
    return window;
  }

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

  /** At most one message, also counting `uncounted` of which there is no line. True once these count as told. */
  async function message(
    guildId: string,
    key: string,
    notices: readonly StaffNotice[],
    uncounted = 0,
  ): Promise<boolean> {
    const window = windowFor(key);
    if (window.failed) return false;
    const shown = notices.slice(0, Math.max(0, LINES - window.lines));
    const rest = notices.length - shown.length + uncounted;
    // Taken before the post: notices told at once never pass the cap together.
    window.lines += shown.length;
    if (rest > 0) window.counted = true;
    const counted = key.endsWith(':rules') ? 'more_actions' : 'more';
    const more = rest > 0 ? [{ key: `moderation.alerts.${counted}`, params: { count: rest } }] : [];
    try {
      const stopped = notices.some(({ problem }) => problem === 'bans_stopped');
      const saver = notices.some((notice) => 'rule' in notice && notice.rule === BAIT_RULE)
        ? await loadBanSaver(pool, guildId)
        : null;
      const who = saver === null ? [] : [{ key: 'moderation.alerts.ban_saved_by', params: { member: saver } }];
      const posted = await post(guildId, window, [...shown.map(lineOf), ...more, ...who], stopped);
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
  }

  function hold(guildId: string, notices: readonly StaffNotice[], uncounted = 0): void {
    let held = gathered.get(guildId);
    if (!held) {
      held = { notices: [], uncounted: 0 };
      gathered.set(guildId, held);
      schedule(() => flush(guildId), GATHER_MS);
    }
    const room = Math.max(0, LINES - held.notices.length);
    held.notices.push(...notices.slice(0, room));
    held.uncounted += uncounted + Math.max(0, notices.length - room);
  }

  async function flush(guildId: string): Promise<void> {
    const key = `${guildId}:rules`;
    const window = windowFor(key);
    // Its count was told, or it was not reached: what waits is told when the next window opens.
    if (window.counted || window.failed) return schedule(() => flush(guildId), window.until - now());
    const held = gathered.get(guildId);
    if (!held) return;
    gathered.delete(guildId);
    // What did not arrive waits for the next window.
    if (!(await message(guildId, key, held.notices, held.uncounted))) hold(guildId, held.notices, held.uncounted);
  }

  return {
    async tell(guildId, notices) {
      if (!notices.every(isPunishment)) return message(guildId, keyOf(guildId, notices), notices);
      hold(guildId, notices);
      return true;
    },
  };
}
