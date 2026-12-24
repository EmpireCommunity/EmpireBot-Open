import {
  auditReason,
  type CaseState,
  type InteractionContext,
  type MemberActor,
  type ModerationCase,
  type ModerationPort,
  type ModerationStaffPort,
  type Person,
  type PunishmentKind,
} from '@empirecommunity/bot-contracts';
import type { Authorizer, Logger } from '@empirecommunity/bot-core';
import { type CaseAudit, closeCase, databaseNow, findCase, findOpenCase, type Pool } from '@empirecommunity/bot-db';

/** What the parts of the moderation service share (docs/contracts/moderation.md). */

export interface ModerationOptions {
  readonly pool: Pool;
  readonly authorizer: Pick<Authorizer, 'authorize' | 'isStaff' | 'recordDenied'>;
  readonly port: ModerationPort;
  /** Where staff hear of temporary bans that were not lifted. */
  readonly staff: ModerationStaffPort;
  /**
   * Bans and kicks a staff member may make in the window; `rules`, the automatic bans a server may get in it, and mutes
   * apart.
   */
  readonly limit: { readonly punishments: number; readonly windowMinutes: number; readonly rules?: number };
  readonly logger: Logger;
  /** The database's clock when absent. */
  readonly now?: () => Date;
  /** How long after its reservation a call to Discord is aborted. */
  readonly callLimitMs?: number;
  /** How long a direct message may take. */
  readonly messageLimitMs?: number;
  /** How long the expiry waits for the read of a ban, and then for its removal. */
  readonly expiryLimitMs?: number;
}

/** Who asks, as the interaction told it. */
export interface Staff {
  readonly guildId: string;
  readonly channelId: string | null;
  readonly actor: MemberActor;
  readonly interaction: InteractionContext;
}

export type ModerationError =
  /** `reasonKey` says why: not allowed, two-factor, suspended, the target, the mirror. */
  | { readonly error: 'not_allowed'; readonly reasonKey: string }
  | {
      readonly error:
        | 'invalid_reason'
        | 'limit_reached'
        /** As `limit_reached`, and whoever asked is suspended from now on. */
        | 'limit_suspended'
        | 'not_in_server'
        | 'bot_cannot'
        /** A temporary ban would give an end to a ban the bot did not make. */
        | 'banned_outside'
        | 'no_open_case'
        | 'no_such_case'
        /** Discord could not be read: nothing was written or sent. */
        | 'discord_unavailable'
        | 'discord_refused'
        /** Nobody can say whether the undo happened: the case stays open. */
        | 'unconfirmed';
    }
  /** With no number while a ban is being made that has no case yet. */
  | { readonly error: 'in_progress'; readonly caseNumber?: number }
  | { readonly error: 'already'; readonly caseNumber: number };

export type Refused = { readonly ok: false } & ModerationError;

export const refuse = (error: ModerationError): Refused => ({ ok: false, ...error });

/** What the direct message to the punished says; the module words it. */
export interface NoticeDetails {
  readonly kind: PunishmentKind;
  readonly number: number;
  readonly reason: string;
  /** Of a mute or a temporary ban. */
  readonly endsAt: Date | null;
  /** False in the second message, after Discord refused what the first one announced. */
  readonly applied: boolean;
}

export type Punished = {
  readonly ok: true;
  readonly number: number;
  readonly state: CaseState;
  /** Null when no direct message was tried, or nothing is known of one. */
  readonly messageSent: boolean | null;
  /** Of a ban: null when it is permanent. */
  readonly endsAt?: Date | null;
};

export const CAPABILITIES = {
  ban: 'moderation.ban',
  kick: 'moderation.kick',
  mute: 'moderation.mute',
  warn: 'moderation.warn',
} as const satisfies Record<PunishmentKind, string>;

export const HISTORY_CAPABILITY = 'moderation.history';
export const EXPIRY_ORIGIN = 'moderation.expiry';
export const MODULE_ID = 'moderation';

/** How old a pending case is before something other than its own request settles it. */
export const PENDING_GRACE_MS = 2 * 60 * 1000;
const CALL_LIMIT_MS = 60_000;
const MESSAGE_LIMIT_MS = 5000;
const EXPIRY_LIMIT_MS = 10_000;

export interface Context extends ModerationOptions {
  readonly clock: () => Promise<Date>;
  readonly callLimitMs: number;
  readonly messageLimitMs: number;
  readonly expiryLimitMs: number;
  /** The members whose ban or mute something is working on: see `lockKey`. */
  readonly locks: Set<string>;
  /** The same of what rules are doing, apart: no moderator waits for a rule. */
  readonly ruling: Set<string>;
  /** Of what is being lifted, by a moderator or at its end: no rule punishes the member meanwhile. */
  readonly lifting: Set<string>;
  /** Until when each server has heard of a rule refused over its limit. */
  readonly overLimit: Map<string, number>;
  /** Servers whose staff heard from this process that automatic bans stopped: nothing stored says they did. */
  readonly heardStops: Set<string>;
}

export function contextOf(options: ModerationOptions): Context {
  const { now, pool, callLimitMs = CALL_LIMIT_MS, messageLimitMs = MESSAGE_LIMIT_MS } = options;
  const { expiryLimitMs = EXPIRY_LIMIT_MS } = options;
  const clock = async () => (now ? now() : databaseNow(pool));
  return { ...options, callLimitMs, messageLimitMs, expiryLimitMs, clock, locks: new Set(), ruling: new Set(), lifting: new Set(), overLimit: new Map(), heardStops: new Set() };
}

/** The ban, the unban and the expiry of one member of a server never run together in the process. */
export const lockKey = (
  { guildId, targetId }: Pick<ModerationCase, 'guildId' | 'targetId'>,
  kind: 'ban' | 'mute',
): string => `${guildId}:${targetId}:${kind}`;

/** Runs `work` with the member taken, or answers "in progress", naming the open case when there is one. */
export async function oneAtATime<Answer>(
  { locks, pool }: Pick<Context, 'locks' | 'pool'>,
  subject: Pick<ModerationCase, 'guildId' | 'targetId'>,
  kind: 'ban' | 'mute',
  work: () => Promise<Answer>,
): Promise<Answer | Refused> {
  const key = lockKey(subject, kind);
  if (locks.has(key)) {
    const open = await findOpenCase(pool, { ...subject, kind });
    return refuse({ error: 'in_progress', ...(open && { caseNumber: open.number }) });
  }
  locks.add(key);
  try {
    return await work();
  } finally {
    locks.delete(key);
  }
}

export async function whileLifting<Answer>(
  { lifting }: Context,
  key: string,
  work: () => Promise<Answer>,
): Promise<Answer> {
  lifting.add(key);
  try {
    return await work();
  } finally {
    lifting.delete(key);
  }
}

/**
 * Whether a ban is the case's: its reason is exactly what the bot sent for it. Once the author is erased from the case,
 * the id is whichever the reason holds, and the whole is built with it before the cut, which its length moves.
 */
export function isCaseBan(
  { number, authorId, authorErased, rule, reason }: ModerationCase,
  banReason: string | null,
): boolean {
  if (banReason === null) return false;
  const person = authorErased ? new RegExp(`^#${number} (\\d{1,20}) `).exec(banReason)?.[1] : authorId;
  const author = rule ?? person;
  return typeof author === 'string' && banReason === auditReason(`#${number} ${author} ${reason}`);
}

/** Rejects at the abort, whatever the work does: the library waits out a rate limit before it looks at a signal. */
export function within<Answer>(work: Promise<Answer>, signal: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export const personOf = ({ guildId, targetId }: Pick<ModerationCase, 'guildId' | 'targetId'>): Person => ({
  guildId,
  userId: targetId,
});

const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const MAX_REASON = 512;

/** Trimmed, or null when it is not a reason: empty, too long or holding a control character, line breaks included. */
export function cleanReason(text: string): string | null {
  const reason = text.trim();
  const length = [...reason].length;
  return length >= 1 && length <= MAX_REASON && !CONTROL.test(reason) ? reason : null;
}

/** authorize again, with the target: the pipeline checked without it. */
export async function authorizeStaff(
  { authorizer }: Context,
  {
    guildId,
    channelId,
    actor,
    interaction,
  }: Omit<Staff, 'interaction'> & { readonly interaction?: InteractionContext },
  capability: string,
  targetId?: string,
): Promise<Refused | null> {
  const outcome = await authorizer.authorize({
    actor,
    ...(interaction && { interaction }),
    guildId,
    ...(channelId !== null && { channelId }),
    capability,
    ...(targetId !== undefined && { target: { userId: targetId } }),
  });
  return outcome.allowed ? null : refuse({ error: 'not_allowed', reasonKey: outcome.reasonKey });
}

/**
 * Whether Discord still shows the ban or timeout of a case; null when it cannot be read. `absent`: the muted member left
 * and the end has not passed. A timeout is assumed to survive a rejoin, to confirm on the test server, so nobody can
 * say, and the case stays open.
 */
export async function isInForce(context: Context, theCase: ModerationCase): Promise<boolean | 'absent' | null> {
  const { port } = context;
  const person = personOf(theCase);
  try {
    if (theCase.kind === 'ban') return (await port.ban(person)) !== null;
    const member = await port.member(person);
    const now = await context.clock();
    if (!member) return theCase.endsAt !== null && theCase.endsAt <= now ? false : 'absent';
    return member.timeoutUntil !== null && member.timeoutUntil > now;
  } catch {
    return null;
  }
}

export const staffAudit = (
  actorId: string,
  capability: string,
  reason: string,
  outcome: CaseAudit['outcome'] = 'success',
): CaseAudit => ({ actorKind: 'member', actorId, capability, reason, outcome });

export const expiryAudit = (reason: string, outcome: CaseAudit['outcome'] = 'success'): CaseAudit => ({
  actorKind: 'system',
  actorId: EXPIRY_ORIGIN,
  capability: CAPABILITIES.ban,
  reason,
  outcome,
});

/**
 * Closes a ban or mute that Discord no longer shows: lifted when an undo was asked for, naming who asked, expired when
 * its end passed, and otherwise lifted by hand if it was confirmed, else not found. Never a pending one.
 */
export async function closeGone(context: Context, asRead: ModerationCase): Promise<void> {
  // Read again now that Discord was: an unban made meanwhile stored who asked before it removed anything.
  const theCase = await findCase(context.pool, asRead.guildId, asRead.number);
  if (!theCase || theCase.closedAt) return;
  const at = await context.clock();
  const { undoBy, undoReason, endsAt, kind, state } = theCase;
  if (undoBy !== null) {
    const audit = staffAudit(undoBy, CAPABILITIES[kind], undoReason ?? theCase.reason);
    await closeCase(context.pool, theCase, { at, as: 'lifted', audit });
    return;
  }
  if (endsAt === null || endsAt > at) {
    // What was never confirmed is not said to have been lifted by somebody.
    await closeCase(context.pool, theCase, { at, as: state === 'unknown' ? 'not_found' : 'lifted_by_hand' });
    return;
  }
  // The end of a temporary ban is the bot's doing, whoever notices it.
  const audit = kind === 'ban' ? expiryAudit(theCase.reason) : undefined;
  await closeCase(context.pool, theCase, { at, as: 'expired', ...(audit && { audit }) });
}
