import type { ModerationCase, PunishmentKind } from '@empirecommunity/bot-contracts';
import { readHistory } from '@empirecommunity/bot-db';

import {
  authorizeStaff,
  contextOf,
  HISTORY_CAPABILITY,
  type ModerationOptions,
  type Punished,
  type Refused,
  type Staff,
} from './context.js';
import { createExpiry, type Expired } from './expiry.js';
import { punish, type PunishRequest } from './punish.js';
import { reconcile, recover } from './recovery.js';
import { punishByRule, resumeBans, type RulePunished, type RulePunishment, type RuleRefused } from './rule.js';
import { undo, type UndoRequest, type Undone, voidWarning, type VoidRequest } from './undo.js';

/** Punishments, their undo and their history. Later modules punish through it too. */

export const HISTORY_PAGE_SIZE = 5;

export interface History {
  readonly ok: true;
  readonly totals: Readonly<Partial<Record<PunishmentKind, number>>>;
  /** Newest first; `authorId` is null when it is not to be shown. */
  readonly cases: readonly ModerationCase[];
}

export interface ModerationService {
  punish(request: PunishRequest): Promise<Punished | Refused>;
  /** A mute or a temporary ban by a rule of the bot: only its code asks, never data read from anywhere. */
  punishByRule(request: RulePunishment): Promise<RulePunished | RuleRefused>;
  /** Automatic bans that stopped at their limit start again, counted from now. */
  resumeRuleBans(staff: Parameters<typeof resumeBans>[1]): Promise<{ readonly ok: true } | Refused>;
  undo(request: UndoRequest): Promise<Undone | Refused>;
  voidWarning(request: VoidRequest): Promise<Undone | Refused>;
  /** Capability only, no hierarchy; each read is audited. */
  history(staff: Staff, targetId: string, page: number): Promise<History | Refused>;
  /** Settles pending cases older than `olderThanMs`: 0 at start, when no request of this process is running. */
  recover(olderThanMs: number): Promise<void>;
  reconcile(): Promise<void>;
  /** Lifts the temporary bans whose end passed, until `signal` aborts, then starts telling staff of the others. */
  expire(signal: AbortSignal): Promise<Expired>;
}

export function createModerationService(options: ModerationOptions): ModerationService {
  const context = contextOf(options);

  return {
    punish: (request) => punish(context, request),
    punishByRule: (request) => punishByRule(context, request),
    resumeRuleBans: (staff) => resumeBans(context, staff),
    undo: (request) => undo(context, request),
    voidWarning: (request) => voidWarning(context, request),
    async history(staff, targetId, page) {
      const refused = await authorizeStaff(context, staff, HISTORY_CAPABILITY);
      if (refused) return refused;
      const { guildId, actor } = staff;
      const read = await readHistory(
        context.pool,
        { guildId, targetId, page: Math.max(1, Math.trunc(page)), pageSize: HISTORY_PAGE_SIZE },
        { actorId: actor.userId, capability: HISTORY_CAPABILITY },
      );
      // Staff reading their own cases are not told who made them.
      const cases = read.cases.map((one) =>
        one.authorErased || targetId === actor.userId ? { ...one, authorId: null } : one,
      );
      return { ok: true, totals: read.totals, cases };
    },
    recover: (olderThanMs) => recover(context, olderThanMs),
    reconcile: () => reconcile(context),
    expire: createExpiry(context),
  };
}
