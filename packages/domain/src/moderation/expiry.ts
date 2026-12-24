import type { ModerationCase } from '@empirecommunity/bot-contracts';
import { errorSummary } from '@empirecommunity/bot-core';
import { closeCase, findCase, loadDueBans, loadUntoldBans, markBansTold, type UntoldBan } from '@empirecommunity/bot-db';

import {
  CAPABILITIES,
  closeGone,
  type Context,
  EXPIRY_ORIGIN,
  expiryAudit,
  isCaseBan,
  lockKey,
  personOf,
  within,
} from './context.js';

/** The end of temporary bans (docs/contracts/moderation.md, "Temporary bans"). It only lifts: it never bans. */

/** Cases of one server taken before the others have been served. */
const BATCH = 20;

/**
 * `skip`: a command has the member, so nothing was learnt of the case. `server`: the rest of that server's cases wait
 * for the next run. `case`: so do they, and this one goes last then.
 */
type Outcome = 'ok' | 'skip' | 'server' | 'case';

/** The lifts are done; staff may still be hearing of those that were not. */
export interface Expired {
  readonly told: Promise<void>;
}

// What the read showed is not trusted for longer than the limit: the removal is aborted then.
async function lift(context: Context, theCase: ModerationCase, signal: AbortSignal): Promise<Outcome> {
  const { pool, port, expiryLimitMs, clock } = context;
  const person = personOf(theCase);
  const limited = () => AbortSignal.any([signal, AbortSignal.timeout(expiryLimitMs)]);
  const read = limited();
  let ban: { readonly reason: string | null } | null;
  try {
    ban = await within(port.ban(person, read), read);
  } catch {
    return 'case';
  }
  const removal = limited();
  if (ban === null) {
    await closeGone(context, theCase);
    return 'ok';
  }
  if (!isCaseBan(theCase, ban.reason)) {
    const audit = expiryAudit(theCase.reason, 'failure');
    await closeCase(pool, theCase, { at: await clock(), as: 'replaced', audit });
    return 'ok';
  }
  if (removal.aborted) return 'case';
  const options = { reason: `#${theCase.number} expired`, signal: removal };
  const result = await within(port.removeBan(person, options), removal).catch(() => 'unknown' as const);
  if (result !== 'done' && result !== 'not_found') return 'case';
  await closeCase(pool, theCase, { at: await clock(), as: 'expired', audit: expiryAudit(theCase.reason) });
  return 'ok';
}

async function expireCase(context: Context, due: ModerationCase, signal: AbortSignal): Promise<Outcome> {
  const { pool, port, authorizer, locks, lifting, clock } = context;
  const { guildId, number } = due;
  const key = lockKey(due, 'ban');
  // The next run takes the case.
  if (locks.has(key)) return 'skip';
  locks.add(key);
  lifting.add(key);
  try {
    // Read again with the member taken: a command may have closed it since the list was made.
    const theCase = await findCase(pool, guildId, number);
    if (!theCase || theCase.closedAt || !theCase.endsAt || theCase.endsAt > (await clock())) return 'ok';
    // With no target: a refusal then names nobody, and a banned person has no place in the hierarchy.
    const actor = { kind: 'system', origin: EXPIRY_ORIGIN } as const;
    const allowed = await authorizer.authorize({ actor, guildId, capability: CAPABILITIES.ban });
    // A server that is not connected is the server's failure, not the case's.
    if (!allowed.allowed || !(await port.mayUnban(guildId).catch(() => false))) return 'server';
    return await lift(context, theCase, signal);
  } catch (error) {
    context.logger.error('moderation.expiry_failed', { guildId, case: number, ...errorSummary(error) });
    return 'case';
  } finally {
    locks.delete(key);
    lifting.delete(key);
  }
}

// After the run's attempt, module on or off: one call for a server, and what it took is not told again.
async function tellStaff({ pool, staff, clock, logger }: Context): Promise<void> {
  const servers = new Map<string, UntoldBan[]>();
  for (const one of await loadUntoldBans(pool, await clock())) {
    servers.set(one.guildId, [...(servers.get(one.guildId) ?? []), one]);
  }
  for (const [guildId, untold] of servers) {
    try {
      if (!(await staff.tell(guildId, untold))) continue;
      await markBansTold(pool, untold, { at: await clock(), audit: expiryAudit('', 'failure') });
    } catch (error) {
      logger.error('moderation.staff_not_told', { guildId, ...errorSummary(error) });
    }
  }
}

const keyOf = ({ guildId, number }: ModerationCase) => `${guildId}:${number}`;
const bySnowflake = (one: string, other: string) => (BigInt(one) < BigInt(other) ? -1 : 1);

/**
 * One run at a time; a run stops taking cases once its signal aborts. Telling staff is apart, one at a time too: a post
 * that hangs delays no later run.
 */
export function createExpiry(context: Context): (signal: AbortSignal) => Promise<Expired> {
  // Kept in memory: which cases failed, the longest ago first, and the server served last.
  const failed = new Map<string, number>();
  let failures = 0;
  let lastServed: string | undefined;
  let running: Promise<void> | null = null;
  let telling: Promise<void> | null = null;

  async function queuesOf(): Promise<Map<string, ModerationCase[]>> {
    const due = await loadDueBans(context.pool, await context.clock());
    const keys = new Set(due.map(keyOf));
    for (const key of failed.keys()) if (!keys.has(key)) failed.delete(key);
    const queues = new Map<string, ModerationCase[]>();
    for (const one of due) queues.set(one.guildId, [...(queues.get(one.guildId) ?? []), one]);
    // Those that never failed keep the order of their ends.
    for (const queue of queues.values()) queue.sort((a, b) => (failed.get(keyOf(a)) ?? 0) - (failed.get(keyOf(b)) ?? 0));
    return queues;
  }

  async function serve(cases: ModerationCase[], signal: AbortSignal): Promise<void> {
    for (const one of cases.splice(0, BATCH)) {
      if (signal.aborted) return;
      const outcome = await expireCase(context, one, signal);
      if (outcome === 'skip') continue;
      if (outcome === 'ok') {
        failed.delete(keyOf(one));
        continue;
      }
      // Out of time is no failure of the case.
      if (outcome === 'case' && !signal.aborted) failed.set(keyOf(one), (failures += 1));
      cases.length = 0;
      return;
    }
  }

  async function liftDue(signal: AbortSignal): Promise<void> {
    const queues = await queuesOf();
    const servers = [...queues.keys()].sort(bySnowflake);
    const next = servers.findIndex((id) => lastServed !== undefined && BigInt(id) > BigInt(lastServed));
    let turn = next > 0 ? [...servers.slice(next), ...servers.slice(0, next)] : servers;
    while (turn.length > 0) {
      for (const guildId of turn) {
        if (signal.aborted) return;
        lastServed = guildId;
        await serve(queues.get(guildId) ?? [], signal);
      }
      turn = turn.filter((guildId) => (queues.get(guildId)?.length ?? 0) > 0);
    }
  }

  const tell = () =>
    (telling ??= tellStaff(context)
      .catch((error: unknown) => context.logger.error('moderation.staff_not_told', errorSummary(error)))
      .finally(() => {
        telling = null;
      }));

  return async (signal) => {
    await (running ??= liftDue(signal).finally(() => {
      running = null;
    }));
    // Also when the run was out of time: a long queue must not keep staff from hearing of it.
    return { told: tell() };
  };
}
