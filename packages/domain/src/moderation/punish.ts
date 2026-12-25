import type { CallResult, MessageSpec, ModerationCase, PunishmentKind } from '@empirecommunity/bot-contracts';
import {
  findCase,
  findCaseByRequest,
  findOpenCase,
  findPendingCase,
  type Reserved,
  reserveCase,
  setMessageSent,
  settleCase,
} from '@empirecommunity/bot-db';

import {
  authorizeStaff,
  CAPABILITIES,
  cleanReason,
  closeGone,
  type Context,
  isInForce,
  type NoticeDetails,
  oneAtATime,
  PENDING_GRACE_MS,
  personOf,
  type Punished,
  refuse,
  type Refused,
  type Staff,
} from './context.js';
import { punishmentAudit, readBack, recoverCase } from './recovery.js';

/** One punishment, in the order of the contract ("Order of a punishment"). */

export interface PunishRequest {
  readonly staff: Staff;
  /** The id of the interaction: a redelivered one answers with the case it made. */
  readonly requestId: string;
  readonly kind: PunishmentKind;
  readonly targetId: string;
  readonly reason: string;
  /** Of a mute or a temporary ban; a ban without it is permanent. */
  readonly durationSeconds?: number;
  /** Of a ban: how much of the member's recent messages Discord deletes. */
  readonly deleteMessageSeconds?: number;
  readonly notice: (details: NoticeDetails) => MessageSpec;
}

export const punished = ({ kind, number, state, messageSent, endsAt }: ModerationCase): Punished => ({
  ok: true,
  number,
  state,
  messageSent,
  ...(kind === 'ban' && { endsAt }),
});

/** What is asked, by a person or by a rule. */
export interface Wanted {
  readonly guildId: string;
  readonly targetId: string;
  readonly kind: PunishmentKind;
  readonly durationSeconds?: number | undefined;
}

// A pending case is in progress, or recovery's once old; a ban or mute Discord no longer shows makes way.
export async function standing(context: Context, { guildId, targetId, kind }: Wanted): Promise<Refused | null> {
  const { pool } = context;
  const subject = { guildId, targetId, kind };
  let pending = await findPendingCase(pool, subject);
  if (pending && (await context.clock()).getTime() - pending.createdAt.getTime() >= PENDING_GRACE_MS) {
    await recoverCase(context, pending);
    pending = await findPendingCase(pool, subject);
  }
  if (pending) return refuse({ error: 'in_progress', caseNumber: pending.number });
  if (kind !== 'ban' && kind !== 'mute') return null;
  const open = await findOpenCase(pool, subject);
  if (!open) return null;
  const inForce = await isInForce(context, open);
  if (inForce === null) return refuse({ error: 'discord_unavailable' });
  if (inForce === 'absent') return refuse({ error: 'not_in_server' });
  if (inForce) return refuse({ error: 'already', caseNumber: open.number });
  await closeGone(context, open);
  return null;
}

// What must be true in Discord before a case is written.
export async function askDiscord(context: Context, { guildId, targetId, kind, durationSeconds }: Wanted) {
  const person = { guildId, userId: targetId };
  try {
    const member = await context.port.member(person);
    const present = member !== null;
    if (!present && kind !== 'ban') return refuse({ error: 'not_in_server' });
    if (kind !== 'warn' && !(await context.port.mayAct(person, kind))) return refuse({ error: 'bot_cannot' });
    // Whatever open case there was has been dealt with: a ban that is there now is one no case accounts for.
    if (kind === 'ban' && durationSeconds !== undefined && (await context.port.ban(person))) {
      return refuse({ error: 'banned_outside' });
    }
    return { ok: true, present, timeoutUntil: member?.timeoutUntil ?? null } as const;
  } catch {
    return refuse({ error: 'discord_unavailable' });
  }
}

// Never blocks or repeats: refused, slow or failing is "not sent".
async function tell(context: Context, theCase: ModerationCase, message: MessageSpec): Promise<boolean> {
  const signal = AbortSignal.timeout(context.messageLimitMs);
  const late = new Promise<false>((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
  try {
    return await Promise.race([context.port.directMessage(personOf(theCase), message, signal), late]);
  } catch {
    return false;
  }
}

const noticeOf = ({ kind, number, reason, endsAt }: ModerationCase, applied = true): NoticeDetails => ({
  kind,
  number,
  reason,
  endsAt,
  applied,
});

type Delivery = Pick<PunishRequest, 'notice' | 'deleteMessageSeconds'> & {
  /** Asked right before the call of a ban: whether something came up since the case was written. */
  readonly withdrawn?: () => boolean;
};

async function call(context: Context, request: Delivery, theCase: ModerationCase, signal: AbortSignal) {
  const { port } = context;
  const person = personOf(theCase);
  const options = { reason: `#${theCase.number} ${theCase.rule ?? theCase.authorId} ${theCase.reason}`, signal };
  if (signal.aborted) return 'unknown';
  try {
    if (theCase.kind === 'ban') {
      if (request.withdrawn?.()) return 'refused';
      return await port.addBan(person, { ...options, deleteMessageSeconds: request.deleteMessageSeconds ?? 0 });
    }
    if (theCase.kind === 'kick') return await port.kick(person, options);
    return await port.setTimeout(person, theCase.endsAt, options);
  } catch {
    return 'unknown';
  }
}

// Step 7: what the answer makes of the case. A case that stays pending is recovery's.
async function conclude(context: Context, theCase: ModerationCase, result: CallResult, messageSent: boolean | null) {
  // A 404 on a kick: the library repeats a call after a 5xx or a timeout, and the first may have worked.
  const unsure = result === 'unknown' || (result === 'not_found' && theCase.kind === 'kick');
  const found = unsure
    ? await readBack(context, theCase)
    : ({ state: result === 'done' ? 'applied' : 'failed' } as const);
  if (!found) return theCase;
  const { state } = found;
  const gone = 'gone' in found && found.gone;
  const closing = state === 'failed' ? null : gone ? 'not_found' : undefined;
  const settled = await settleCase(context.pool, theCase, {
    state,
    messageSent,
    ...(closing !== undefined && { close: { at: await context.clock(), as: closing } }),
    audit: punishmentAudit(theCase, state),
  });
  return settled ?? (await findCase(context.pool, theCase.guildId, theCase.number)) ?? theCase;
}

export async function apply(context: Context, request: Delivery, theCase: ModerationCase, present: boolean) {
  // Counted from the reservation: a call a rate limit is holding by then is never sent later.
  const signal = AbortSignal.timeout(context.callLimitMs);
  // Before the call: afterwards there may be no server shared with the member.
  const before = theCase.kind === 'ban' || theCase.kind === 'kick';
  const tried = before && present;
  const sentBefore = tried && (await tell(context, theCase, request.notice(noticeOf(theCase))));
  const result = await call(context, request, theCase, signal);
  const settled = await conclude(context, theCase, result, before ? sentBefore : null);
  if (settled.state === 'failed' && sentBefore) {
    await tell(context, settled, request.notice(noticeOf(settled, false)));
  }
  if (!before && settled.state === 'applied') {
    const sent = await tell(context, settled, request.notice(noticeOf(settled)));
    await setMessageSent(context.pool, settled, sent);
    return punished({ ...settled, messageSent: sent });
  }
  return punished({ ...settled, messageSent: tried ? sentBefore : null });
}

function refusedBy(context: Context, request: PunishRequest, reserved: Exclude<Reserved, { case: unknown }>): Refused {
  const { status } = reserved;
  if (status === 'in_progress') return refuse({ error: 'in_progress', caseNumber: reserved.number });
  if (status === 'open') return refuse({ error: 'already', caseNumber: reserved.number });
  if (status === 'suspended') return refuse({ error: 'not_allowed', reasonKey: 'errors.actor_suspended' });
  // Only a rule's reservation answers these.
  if (status === 'module_off' || status === 'lifted_since' || status === 'bans_stopped') {
    throw new Error(`a staff punishment refused as ${status}`);
  }
  context.authorizer.recordDenied({
    guildId: request.staff.guildId,
    actorKind: 'member',
    actorId: request.staff.actor.userId,
    capability: CAPABILITIES[request.kind],
    target: { kind: 'member', id: request.targetId },
    reason: 'limit_reached',
  });
  return refuse({ error: status === 'limit_suspended' ? status : 'limit_reached' });
}

export async function punish(context: Context, request: PunishRequest): Promise<Punished | Refused> {
  const { staff, kind, targetId, requestId } = request;
  const reason = cleanReason(request.reason);
  if (reason === null) return refuse({ error: 'invalid_reason' });
  const capability = CAPABILITIES[kind];
  const refused = await authorizeStaff(context, staff, capability, targetId);
  if (refused) return refused;
  const made = await findCaseByRequest(context.pool, staff.guildId, requestId);
  if (made) return punished(made);
  if (kind !== 'ban') return carryOut(context, request, reason);
  return oneAtATime(context, { guildId: staff.guildId, targetId }, 'ban', () => carryOut(context, request, reason));
}

async function carryOut(context: Context, request: PunishRequest, reason: string): Promise<Punished | Refused> {
  const { staff, kind, targetId, requestId } = request;
  const capability = CAPABILITIES[kind];
  const wanted = { guildId: staff.guildId, targetId, kind, durationSeconds: request.durationSeconds };
  const held = await standing(context, wanted);
  if (held) return held;
  const asked = await askDiscord(context, wanted);
  if (!asked.ok) return asked;
  // Again, without the interaction, whose roles are those held before those reads, which a rate limit may have held:
  // the mirror says what the person holds now.
  const current = { guildId: staff.guildId, channelId: staff.channelId, actor: staff.actor };
  const demoted = await authorizeStaff(context, current, capability, targetId);
  if (demoted) return demoted;

  const at = await context.clock();
  const { durationSeconds } = request;
  // A mute always has a duration; a ban without one is permanent. The end counts from the reservation.
  const lasts = kind === 'mute' || (kind === 'ban' && durationSeconds !== undefined);
  const reserved = await reserveCase(context.pool, {
    guildId: staff.guildId,
    targetId,
    kind,
    authorId: staff.actor.userId,
    reason,
    requestId,
    at,
    endsAt: lasts ? new Date(at.getTime() + (durationSeconds ?? 0) * 1000) : null,
    punishments: context.limit.punishments,
    windowMinutes: context.limit.windowMinutes,
    capability,
  });
  if (!('case' in reserved)) return refusedBy(context, request, reserved);
  if (reserved.status === 'duplicate') return punished(reserved.case);
  const theCase = reserved.case;
  if (kind !== 'warn') return apply(context, request, theCase, asked.present);
  const sent = await tell(context, theCase, request.notice(noticeOf(theCase)));
  await setMessageSent(context.pool, theCase, sent);
  return punished({ ...theCase, messageSent: sent });
}
