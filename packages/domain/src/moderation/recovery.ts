import { BAN_PAGE_SIZE, type CaseState, type ModerationCase } from '@empirecommunity/bot-contracts';
import { errorSummary } from '@empirecommunity/bot-core';
import {
  loadCasesToReconcile,
  loadPendingCases,
  settleCase,
  type Settlement,
} from '@empirecommunity/bot-db';

import { CAPABILITIES, closeGone, type Context, isCaseBan, isInForce, personOf } from './context.js';

/** Recovery and reconciliation: they read Discord and never call an action again. */

/** How far the end Discord returns may be from the one of the case. */
const END_TOLERANCE_MS = 1000;

export interface ReadBack {
  readonly state: 'applied' | 'unknown';
  /** For an unknown ban or mute: it is not there, so the case closes at once. */
  readonly gone?: true;
}

/** What Discord shows of a case whose call has no answer; null when it cannot be read, so that the case waits. */
export async function readBack({ port, clock }: Context, theCase: ModerationCase): Promise<ReadBack | null> {
  const { kind, endsAt } = theCase;
  const person = personOf(theCase);
  // Nothing Discord shows says that a kick was ours.
  if (kind === 'kick' || kind === 'warn') return { state: 'unknown' };
  try {
    if (kind === 'ban') {
      const ban = await port.ban(person);
      // Discord may still carry out a call that was aborted, and a temporary ban closed here would then never end: it
      // stays open until a later read, of the reconciliation or of the expiry at its end, finds it gone too.
      if (ban === null) return endsAt ? { state: 'unknown' } : { state: 'unknown', gone: true };
      return { state: isCaseBan(theCase, ban.reason) ? 'applied' : 'unknown' };
    }
    const member = await port.member(person);
    // A timeout is assumed to survive a rejoin, to confirm on the test server: a member who left says nothing about it.
    if (!member) return { state: 'unknown' };
    const until = member.timeoutUntil;
    if (until && endsAt && Math.abs(until.getTime() - endsAt.getTime()) <= END_TOLERANCE_MS) {
      return { state: 'applied' };
    }
    return until && until > (await clock()) ? { state: 'unknown' } : { state: 'unknown', gone: true };
  } catch {
    return null;
  }
}

/** The audit row of a settled punishment, without its actor. */
export function punishmentAudit({ kind, reason }: ModerationCase, state: Settlement['state']): Settlement['audit'] {
  return { capability: CAPABILITIES[kind], reason, outcome: state === 'applied' ? 'success' : 'failure' };
}

/** Staff hear of each punishment a rule gave, also one that only a later read settles. */
export function tellPunished({ staff }: Context, theCase: ModerationCase, state: CaseState): void {
  const { guildId, kind, rule, number, targetId } = theCase;
  if (rule === null || state === 'failed') return;
  const problem = state === 'applied' ? (kind === 'ban' ? 'punished_ban' : 'punished_mute') : 'unconfirmed';
  void staff.tell(guildId, [{ problem, rule, number, memberId: targetId }]);
}

/** Settles one pending case from what Discord shows. Writes the audit row and sends no message. */
export async function recoverCase(context: Context, theCase: ModerationCase): Promise<void> {
  const found = await readBack(context, theCase);
  if (!found) return;
  const { state, gone } = found;
  const settled = await settleCase(context.pool, theCase, {
    state,
    messageSent: null,
    ...(gone && { close: { at: await context.clock(), as: 'not_found' } }),
    audit: punishmentAudit(theCase, state),
  });
  if (settled) tellPunished(context, settled, state);
}

async function each(context: Context, cases: readonly ModerationCase[], work: (one: ModerationCase) => Promise<void>) {
  for (const theCase of cases) {
    try {
      await work(theCase);
    } catch (error) {
      const { guildId, number } = theCase;
      context.logger.error('moderation.case_not_checked', { guildId, case: number, ...errorSummary(error) });
    }
  }
}

/** Every pending case older than `olderThanMs`, whether the module is on or off. */
export async function recover(context: Context, olderThanMs: number): Promise<void> {
  const before = new Date((await context.clock()).getTime() - olderThanMs);
  await each(context, await loadPendingCases(context.pool, before), (theCase) => recoverCase(context, theCase));
}

/**
 * The bans of one server, sorted by user id, read a page at a time. An absence in a page only makes a candidate: that
 * ban is read before its case is closed, and only "no ban" closes it. A page or a ban that cannot be read leaves the
 * rest of the server's bans for the next run.
 */
async function reconcileBans(context: Context, guildId: string, cases: readonly ModerationCase[]): Promise<void> {
  let rest = cases;
  while (rest.length > 0) {
    const after = String(BigInt(rest[0]?.targetId ?? 1) - 1n);
    const page = await context.port.bans(guildId, after);
    const listed = new Set(page);
    // A full page says nothing about the ids above its last.
    const end = page.length < BAN_PAGE_SIZE ? null : BigInt(page.at(-1) ?? 0);
    const covered = rest.filter(({ targetId }) => end === null || BigInt(targetId) <= end);
    if (covered.length === 0) return;
    for (const theCase of covered) {
      if (listed.has(theCase.targetId)) continue;
      const inForce = await isInForce(context, theCase);
      if (inForce === null) return;
      if (inForce === false) await closeGone(context, theCase);
    }
    rest = rest.slice(covered.length);
  }
}

/** The open bans and mutes, module on or off: only a definite answer closes one. */
export async function reconcile(context: Context): Promise<void> {
  const cases = await loadCasesToReconcile(context.pool);
  const bans = new Map<string, ModerationCase[]>();
  for (const one of cases.filter(({ kind }) => kind === 'ban')) {
    bans.set(one.guildId, [...(bans.get(one.guildId) ?? []), one]);
  }
  for (const [guildId, open] of bans) {
    open.sort((a, b) => (BigInt(a.targetId) < BigInt(b.targetId) ? -1 : 1));
    try {
      await reconcileBans(context, guildId, open);
    } catch (error) {
      context.logger.error('moderation.bans_not_checked', { guildId, ...errorSummary(error) });
    }
  }
  // A member who cannot be read leaves the server's other mutes for the next run: each would likely fail the same way.
  const unreadable = new Set<string>();
  const mutes = cases.filter(({ kind }) => kind === 'mute');
  await each(context, mutes, async (theCase) => {
    if (unreadable.has(theCase.guildId)) return;
    const inForce = await isInForce(context, theCase);
    if (inForce === null) unreadable.add(theCase.guildId);
    if (inForce === false) await closeGone(context, theCase);
  });
}
