import type { MessageLine, MessageSpec, ModerationCase, PunishmentKind } from '@empirecommunity/bot-contracts';

/** What the module says: to the punished by direct message, and to staff about a member's history. */

/** A reason in the history, once escaped: five of them still fit one message. */
const HISTORY_REASON = 200;

export interface NoticeText {
  readonly kind: PunishmentKind;
  readonly number: number;
  readonly reason: string;
  readonly applied: boolean;
}

/** No name of staff. `duration` is the choice of a mute, such as "1h". */
export function notice({ kind, number, reason, applied }: NoticeText, duration?: string): MessageSpec {
  if (!applied) return { key: 'moderation.notice.not_applied', params: { number } };
  const lines: MessageLine[] = duration ? [{ key: `moderation.notice.duration.${duration}` }] : [];
  lines.push({ key: 'moderation.notice.reason', params: { reason } });
  return { key: `moderation.notice.${kind}`, params: { number }, lines };
}

const date = (at: Date) => `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function linesOf({ number, kind, state, createdAt, endsAt, closedAt, closedAs, authorId, reason }: ModerationCase) {
  const lines: MessageLine[] = [{ key: `moderation.history.kind.${kind}`, params: { number, date: date(createdAt) } }];
  if (state !== 'applied') lines.push({ key: `moderation.history.state.${state}` });
  if (closedAs && closedAt) {
    lines.push({ key: `moderation.history.closed.${closedAs}`, params: { date: date(closedAt) } });
  } else if (endsAt) {
    lines.push({ key: 'moderation.history.ends', params: { date: date(endsAt) } });
  }
  if (authorId !== null) lines.push({ key: 'moderation.history.by', params: { author: authorId } });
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
