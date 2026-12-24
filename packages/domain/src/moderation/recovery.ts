import type { ModerationCase } from '@empirecommunity/bot-contracts';
import { errorSummary } from '@empirecommunity/bot-core';
import {
  loadCasesToReconcile,
  loadPendingCases,
  settleCase,
  type Settlement,
} from '@empirecommunity/bot-db';

import { CAPABILITIES, closeGone, type Context, isCaseBan, isInForce, MODULE_ID, personOf } from './context.js';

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
      // A temporary ban past its end stays open for the expiry, which closes it as expired.
      if (ban === null) return endsAt && endsAt <= (await clock()) ? { state: 'unknown' } : { state: 'unknown', gone: true };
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

/** Settles one pending case from what Discord shows. Writes the audit row and sends no message. */
export async function recoverCase(context: Context, theCase: ModerationCase): Promise<void> {
  const found = await readBack(context, theCase);
  if (!found) return;
  const { state, gone } = found;
  await settleCase(context.pool, theCase, {
    state,
    messageSent: null,
    ...(gone && { close: { at: await context.clock(), as: 'not_found' } }),
    audit: punishmentAudit(theCase, state),
  });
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

/** The open bans and mutes of the servers where the module is on: only a definite answer closes one. */
export async function reconcile(context: Context): Promise<void> {
  // Bans and mutes are read with different permissions: one that cannot be read leaves the rest of its kind, in that
  // server, for the next run, since each further read would likely fail the same way.
  const unreadable = new Set<string>();
  await each(context, await loadCasesToReconcile(context.pool, MODULE_ID), async (theCase) => {
    const read = `${theCase.guildId}:${theCase.kind}`;
    if (unreadable.has(read)) return;
    const inForce = await isInForce(context, theCase);
    if (inForce === null) unreadable.add(read);
    if (inForce === false) await closeGone(context, theCase);
  });
}
