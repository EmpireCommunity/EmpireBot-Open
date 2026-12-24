import type { MessageSpec, ModerationCase, PunishmentKind } from '@empirecommunity/bot-contracts';
import {
  areRuleBansStopped,
  findCaseByRequest,
  findOpenCase,
  type Reservation,
  reserveCase,
  resumeRuleBans,
} from '@empirecommunity/bot-db';
import { DEFAULT_AUTOMOD_LIMIT } from '@empirecommunity/bot-core';

import {
  authorizeStaff,
  CAPABILITIES,
  cleanReason,
  closeGone,
  type Context,
  isInForce,
  lockKey,
  MODULE_ID,
  type NoticeDetails,
  oneAtATime,
  type Punished,
  refuse,
  type Refused,
  type Staff,
} from './context.js';
import { apply, askDiscord, punished, standing } from './punish.js';
import { tellPunished } from './recovery.js';

/**
 * Punishment by a rule of the bot (docs/contracts/moderation.md): a mute or a temporary ban, through the same order as a
 * staff punishment, with its own limits and no author. Only code of the bot asks for one.
 */

export interface RulePunishment {
  readonly guildId: string;
  /** Where the message was. */
  readonly channelId: string | null;
  /** The origin its module declares with the capability, such as `automod.flood`. */
  readonly rule: string;
  readonly targetId: string;
  /** The message it punishes: delivered again, it answers with the same case. */
  readonly message: { readonly id: string; readonly postedAt: Date };
  readonly kind: 'mute' | 'ban';
  /** A rule's ban always ends. */
  readonly durationSeconds: number;
  readonly deleteMessageSeconds?: number;
  /** A fixed text of the rule in the server's language, never anything of the message. */
  readonly reason: string;
  readonly notice: (details: NoticeDetails) => MessageSpec;
}

export type RuleRefused =
  | Refused
  | {
      readonly ok: false;
      /**
       * `already_muted`: a timeout no case accounts for, which the rule's would replace and might shorten.
       * `target_staff`: no rule acts on staff (docs/contracts/permissions.md, "Staff roles").
       */
      readonly error: 'module_off' | 'lifted_since' | 'invalid_duration' | 'already_muted' | 'target_staff';
    };

/** `kind` is what was done: a mute where bans are stopped, and what a ban asked to delete then stays. */
export type RulePunished = Punished & { readonly kind: 'mute' | 'ban' };

/** The mute given instead of a ban once automatic bans are stopped. */
export const STOPPED_BAN_MUTE_SECONDS = 86_400;
const LONGEST: Readonly<Record<RulePunishment['kind'], number>> = { mute: 28 * 86_400, ban: 90 * 86_400 };
/** As much as Discord deletes with a ban. */
const MAX_DELETE_SECONDS = 604_800;

// Never the owner, the bot, someone above it or staff, and only with a mirror that is fresh.
async function authorizeRule({ authorizer }: Context, request: RulePunishment): Promise<RuleRefused | null> {
  const { guildId, channelId, rule, targetId, kind } = request;
  const outcome = await authorizer.authorize({
    actor: { kind: 'system', origin: rule },
    guildId,
    ...(channelId !== null && { channelId }),
    capability: CAPABILITIES[kind],
    target: { userId: targetId },
  });
  if (!outcome.allowed) return refuse({ error: 'not_allowed', reasonKey: outcome.reasonKey });
  return (await authorizer.isStaff(guildId, targetId)) ? { ok: false, error: 'target_staff' } : null;
}

// The first refusal over a limit in a window is told; the others only counted out.
async function overLimit(context: Context, { guildId, rule, targetId, kind }: RulePunishment): Promise<RuleRefused> {
  context.authorizer.recordDenied({
    guildId,
    actorKind: 'system',
    actorId: rule,
    capability: CAPABILITIES[kind],
    target: { kind: 'member', id: targetId },
    reason: 'limit_reached',
  });
  const now = (await context.clock()).getTime();
  if ((context.overLimit.get(guildId) ?? 0) <= now) {
    context.overLimit.set(guildId, now + context.limit.windowMinutes * 60_000);
    void context.staff.tell(guildId, [{ problem: 'over_limit', rule, memberId: targetId }]).then((heard) => {
      if (!heard) context.overLimit.delete(guildId);
    });
  }
  return refuse({ error: 'limit_reached' });
}

// Each process tells it again until staff heard it, so that neither a failed post nor a crash loses it.
async function tellStopped(context: Context, guildId: string, rule: string): Promise<void> {
  context.heardStops.add(guildId);
  if (!(await context.staff.tell(guildId, [{ problem: 'bans_stopped', rule }]))) context.heardStops.delete(guildId);
}

// Whatever its own pre-checks would say: a bot that may no longer ban still mutes.
function muteInstead(context: Context, request: RulePunishment): Promise<RulePunished | RuleRefused> {
  return punishByRule(context, { ...request, kind: 'mute', durationSeconds: STOPPED_BAN_MUTE_SECONDS });
}

// Staff may have lifted the member's other punishment by hand, or without an answer yet: Discord says.
async function noticeLift(context: Context, { guildId, targetId, kind }: RulePunishment): Promise<Refused | null> {
  const open = await findOpenCase(context.pool, { guildId, targetId, kind: kind === 'ban' ? 'mute' : 'ban' });
  if (!open || open.state === 'pending') return null;
  const inForce = await isInForce(context, open);
  if (inForce === null) return refuse({ error: 'discord_unavailable' });
  if (inForce === false) await closeGone(context, open);
  return null;
}

// Staff come first: a rule leaves a member who is being freed, of either punishment, or punished by a moderator.
function yieldsToStaff({ locks, lifting }: Context, { guildId, targetId, kind }: RulePunishment): Refused | null {
  const subject = { guildId, targetId };
  const busy = locks.has(lockKey(subject, kind)) || (['ban', 'mute'] as const).some((one) => lifting.has(lockKey(subject, one)));
  return busy ? refuse({ error: 'in_progress' }) : null;
}

const ruled = (theCase: ModerationCase, outcome = punished(theCase)): RulePunished => ({
  ...outcome,
  kind: theCase.kind as RulePunishment['kind'],
});

/** `bans_stopped`: a mute is to be given instead, once the member is free again. */
async function carryOut(
  context: Context,
  request: RulePunishment,
  reason: string,
): Promise<RulePunished | RuleRefused | 'bans_stopped'> {
  const { guildId, rule, targetId, kind, durationSeconds, message } = request;
  const wanted = { guildId, targetId, kind: kind as PunishmentKind, durationSeconds };
  const held =
    yieldsToStaff(context, request) ?? (await noticeLift(context, request)) ?? (await standing(context, wanted));
  if (held) return held;
  const asked = await askDiscord(context, wanted);
  if (!asked.ok) return asked;
  const { timeoutUntil } = asked;
  if (kind === 'mute' && timeoutUntil && timeoutUntil > (await context.clock())) {
    return { ok: false, error: 'already_muted' };
  }
  // Again, after reads a rate limit may have held: the mirror says what stands now.
  const changed = (await authorizeRule(context, request)) ?? yieldsToStaff(context, request);
  if (changed) return changed;

  const at = await context.clock();
  const reservation: Reservation = {
    guildId,
    targetId,
    kind,
    authorId: null,
    rule: { origin: rule, postedAt: message.postedAt },
    reason,
    requestId: requestIdOf(request),
    at,
    endsAt: new Date(at.getTime() + durationSeconds * 1000),
    punishments: context.limit.rules ?? DEFAULT_AUTOMOD_LIMIT,
    windowMinutes: context.limit.windowMinutes,
    capability: CAPABILITIES[kind],
  };
  const reserved = await reserveCase(context.pool, reservation);
  if (reserved.status === 'bans_stopped') {
    if (reserved.now) void tellStopped(context, guildId, rule);
    return 'bans_stopped';
  }
  if (!('case' in reserved)) {
    const { status } = reserved;
    if (status === 'module_off' || status === 'lifted_since') return { ok: false, error: status };
    if (status === 'in_progress') return refuse({ error: 'in_progress', caseNumber: reserved.number });
    if (status === 'open') return refuse({ error: 'already', caseNumber: reserved.number });
    return overLimit(context, request);
  }
  if (reserved.status === 'duplicate') return ruled(reserved.case);
  if (reserved.stoppedBans) void tellStopped(context, guildId, rule);
  // An unmute that started after the last check: the ban is not made, and the case closes as failed.
  const withdrawn = () => yieldsToStaff(context, request) !== null;
  const done = await apply(context, { ...request, withdrawn }, reserved.case, asked.present);
  tellPunished(context, reserved.case, done.state);
  return ruled(reserved.case, done);
}

// One case for one message, whichever rule of the module finds it.
const requestIdOf = ({ rule, message }: RulePunishment) => `${rule.split('.')[0]}:${message.id}`;

export async function punishByRule(context: Context, request: RulePunishment): Promise<RulePunished | RuleRefused> {
  const { guildId, rule, targetId, kind, durationSeconds, deleteMessageSeconds = 0 } = request;
  const reason = cleanReason(request.reason);
  if (reason === null) return refuse({ error: 'invalid_reason' });
  const within = (seconds: number, least: number, most: number) =>
    Number.isInteger(seconds) && seconds >= least && seconds <= most;
  if (!within(durationSeconds, 1, LONGEST[kind]) || !within(deleteMessageSeconds, 0, MAX_DELETE_SECONDS)) {
    return { ok: false, error: 'invalid_duration' };
  }
  // The origins of this module are its own work, such as the expiry, and no rule.
  if (rule.startsWith(`${MODULE_ID}.`)) return refuse({ error: 'not_allowed', reasonKey: 'errors.denied' });
  const refused = await authorizeRule(context, request);
  if (refused) return refused;
  const made = await findCaseByRequest(context.pool, guildId, requestIdOf(request));
  if (made) return ruled(made);
  if (kind === 'ban' && (await areRuleBansStopped(context.pool, guildId))) {
    if (!context.heardStops.has(guildId)) void tellStopped(context, guildId, rule);
    return muteInstead(context, request);
  }
  // One rule at a time for a member and a kind, so that a flood of one asks Discord once.
  const own = { locks: context.ruling, pool: context.pool };
  const outcome = await oneAtATime(own, { guildId, targetId }, kind, () => carryOut(context, request, reason));
  return outcome === 'bans_stopped' ? muteInstead(context, request) : outcome;
}

/**
 * Rules ban again in a server: only somebody who may ban, two-factor included, says so, and the audit log names them.
 */
export async function resumeBans(
  context: Context,
  staff: Omit<Staff, 'interaction'> & { readonly interaction?: Staff['interaction'] },
): Promise<{ readonly ok: true } | Refused> {
  const refused = await authorizeStaff(context, staff, CAPABILITIES.ban);
  if (refused) return refused;
  const { guildId, actor } = staff;
  const action = CAPABILITIES.ban;
  await resumeRuleBans(context.pool, { guildId, actorKind: 'member', actorId: actor.userId, action });
  return { ok: true };
}
