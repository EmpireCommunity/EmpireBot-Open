import type { CallResult, ModerationCase } from '@empirecommunity/bot-contracts';
import {
  clearUndo,
  closeCase,
  findCase,
  findOpenCase,
  recordUndoFailure,
  requestUndo,
  voidCase,
} from '@empirecommunity/bot-db';

import {
  authorizeStaff,
  CAPABILITIES,
  cleanReason,
  closeGone,
  type Context,
  isInForce,
  PENDING_GRACE_MS,
  personOf,
  refuse,
  type Refused,
  type Staff,
  staffAudit,
} from './context.js';
import { recoverCase } from './recovery.js';

/** unban, unmute and unwarn (docs/contracts/moderation.md, "Undo"). Not counted by the limits. */

export interface UndoRequest {
  readonly staff: Staff;
  readonly kind: 'ban' | 'mute';
  readonly targetId: string;
  readonly reason: string;
}

export interface VoidRequest {
  readonly staff: Staff;
  readonly number: number;
  readonly reason: string;
}

export type Undone = {
  readonly ok: true;
  readonly number: number;
  /** True when Discord no longer showed it before anything was asked. */
  readonly alreadyGone: boolean;
};

const undone = ({ number }: ModerationCase, alreadyGone = false): Undone => ({ ok: true, number, alreadyGone });

async function openCase(context: Context, { staff, kind, targetId }: UndoRequest) {
  const subject = { guildId: staff.guildId, targetId, kind };
  let open = await findOpenCase(context.pool, subject);
  if (open?.state === 'pending' && (await context.clock()).getTime() - open.createdAt.getTime() >= PENDING_GRACE_MS) {
    await recoverCase(context, open);
    open = await findOpenCase(context.pool, subject);
  }
  if (!open) return refuse({ error: 'no_open_case' });
  return open.state === 'pending' ? refuse({ error: 'in_progress', caseNumber: open.number }) : open;
}

async function call(context: Context, theCase: ModerationCase, reason: string): Promise<CallResult> {
  const options = { reason, signal: AbortSignal.timeout(context.callLimitMs) };
  try {
    const person = personOf(theCase);
    return await (theCase.kind === 'ban'
      ? context.port.removeBan(person, options)
      : context.port.setTimeout(person, null, options));
  } catch {
    return 'unknown';
  }
}

async function lift(context: Context, theCase: ModerationCase, staff: Staff, reason: string): Promise<Undone | Refused> {
  const { pool } = context;
  const by = staff.actor.userId;
  if (!(await requestUndo(pool, theCase, { by, reason }))) return refuse({ error: 'no_open_case' });
  const result = await call(context, theCase, `#${theCase.number} ${by} ${reason}`);
  const capability = CAPABILITIES[theCase.kind];
  // "Unknown member": they left, and the timeout is assumed to be there when they are back, to confirm on the test
  // server. "Unknown ban": we asked for it.
  const left = result === 'not_found' && theCase.kind === 'mute';
  if (result === 'refused' || result === 'unknown' || left) {
    // An unknown result keeps the request: whoever finds the punishment gone names who asked.
    if (result !== 'unknown') await clearUndo(pool, theCase);
    await recordUndoFailure(pool, theCase, staffAudit(by, capability, reason, 'failure'));
    if (left) return refuse({ error: 'not_in_server' });
    return refuse({ error: result === 'refused' ? 'discord_refused' : 'unconfirmed' });
  }
  const at = await context.clock();
  await closeCase(pool, theCase, { at, as: 'lifted', audit: staffAudit(by, capability, reason) });
  return undone(theCase);
}

/** `running` holds the cases whose call is out, so that one undo is asked of Discord at a time. */
export async function undo(context: Context, request: UndoRequest, running: Set<string>): Promise<Undone | Refused> {
  const { staff, kind, targetId } = request;
  const reason = cleanReason(request.reason);
  if (reason === null) return refuse({ error: 'invalid_reason' });
  const refused = await authorizeStaff(context, staff, CAPABILITIES[kind], targetId);
  if (refused) return refused;
  const open = await openCase(context, request);
  if ('ok' in open) return open;
  const key = `${open.guildId}:${open.number}`;
  if (running.has(key)) return refuse({ error: 'in_progress', caseNumber: open.number });
  running.add(key);
  try {
    let allowed: boolean;
    try {
      allowed = await context.port.mayAct(personOf(open), kind);
    } catch {
      return refuse({ error: 'discord_unavailable' });
    }
    if (!allowed) return refuse({ error: 'bot_cannot' });
    const inForce = await isInForce(context, open);
    if (inForce === null) return refuse({ error: 'discord_unavailable' });
    if (inForce === 'absent') return refuse({ error: 'not_in_server' });
    if (!inForce) {
      await closeGone(context, open);
      return undone(open, true);
    }
    return await lift(context, open, staff, reason);
  } finally {
    running.delete(key);
  }
}

export async function voidWarning(context: Context, request: VoidRequest): Promise<Undone | Refused> {
  const { staff, number } = request;
  const reason = cleanReason(request.reason);
  if (reason === null) return refuse({ error: 'invalid_reason' });
  const warning = await findCase(context.pool, staff.guildId, number);
  if (warning?.kind !== 'warn') {
    const refused = await authorizeStaff(context, staff, CAPABILITIES.warn);
    return refused ?? refuse({ error: 'no_such_case' });
  }
  const refused = await authorizeStaff(context, staff, CAPABILITIES.warn, warning.targetId);
  if (refused) return refused;
  const audit = staffAudit(staff.actor.userId, CAPABILITIES.warn, reason);
  return (await voidCase(context.pool, warning, audit)) ? undone(warning) : refuse({ error: 'no_open_case' });
}
