import type { MessageLine, MessageSpec, ModerationCase, PunishmentKind } from '@empirecommunity/bot-contracts';

/** What the module says: to the punished by direct message, and to staff about a member's history. */

/** A reason in the history, once escaped: five of them still fit one message. */
const HISTORY_REASON = 200;

export interface NoticeText {
  readonly kind: PunishmentKind;
  readonly number: number;
  readonly reason: string;
  /** Of a temporary ban or a mute. */
  readonly endsAt: Date | null;
  readonly applied: boolean;
}

const date = (at: Date) => `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** When a ban ends, or that it does not, under the keys of `prefix`. */
export const banEnd = (prefix: string, endsAt: Date | null): MessageLine =>
  endsAt ? { key: `${prefix}.ends`, params: { date: date(endsAt) } } : { key: `${prefix}.permanent` };

/** No name of staff. `duration` is the choice of a mute or a temporary ban, such as "1h". */
export function notice({ kind, number, reason, endsAt, applied }: NoticeText, duration?: string): MessageSpec {
  if (!applied) return { key: 'moderation.notice.not_applied', params: { number } };
  const lines: MessageLine[] = duration ? [{ key: `moderation.notice.duration.${duration}` }] : [];
  if (kind === 'ban') lines.push(banEnd('moderation.notice', endsAt));
  lines.push({ key: 'moderation.notice.reason', params: { reason } });
  return { key: `moderation.notice.${kind}`, params: { number }, lines };
}

// A ban says its end, or that it has none, open or closed: on the first line, so that a page still fits one message.
function headOf({ number, kind, createdAt, endsAt }: ModerationCase): MessageLine {
  const made = date(createdAt);
  if (kind === 'ban' && endsAt) {
    const params = { number, date: made.replace(' UTC', ''), end: date(endsAt) };
    return { key: 'moderation.history.kind.temporary_ban', params };
  }
  return { key: `moderation.history.kind.${kind}`, params: { number, date: made } };
}

function linesOf(theCase: ModerationCase) {
  const { kind, state, endsAt, closedAt, closedAs, authorId, reason } = theCase;
  const lines: MessageLine[] = [headOf(theCase)];
  if (state !== 'applied') lines.push({ key: `moderation.history.state.${state}` });
  if (closedAs && closedAt) {
    lines.push({ key: `moderation.history.closed.${closedAs}`, params: { date: date(closedAt) } });
  } else if (endsAt && kind !== 'ban') {
    lines.push({ key: 'moderation.history.ends', params: { date: date(endsAt) } });
  }
  if (authorId !== null) lines.push({ key: 'moderation.history.by', params: { author: authorId } });
  // The rules of the bot are automod's.
  else if (theCase.rule !== null) lines.push({ key: 'moderation.history.by_rule' });
  lines.push({ key: 'moderation.history.reason', params: { reason }, max: { reason: HISTORY_REASON } });
  return lines;
}

export interface HistoryPage {
  readonly user: string;
  readonly page: number;
  readonly pageSize: number;
  readonly totals: Readonly<Partial<Record<PunishmentKind, number>>>;
  readonly cases: readonly ModerationCase[];
}

export function historyMessage({ user, page, pageSize, totals, cases }: HistoryPage): MessageSpec {
  const { ban = 0, kick = 0, mute = 0, warn = 0 } = totals;
  const total = ban + kick + mute + warn;
  if (total === 0) return { key: 'moderation.history.empty', params: { user } };
  return {
    key: 'moderation.history.title',
    params: { user },
    lines: [
      { key: 'moderation.history.totals', params: { bans: ban, kicks: kick, mutes: mute, warns: warn } },
      ...cases.flatMap(linesOf),
      { key: 'moderation.history.page', params: { page, pages: Math.ceil(total / pageSize) } },
    ],
  };
}
