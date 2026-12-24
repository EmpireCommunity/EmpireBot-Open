import type { MessageSpec, PunishmentKind } from '@empirecommunity/bot-contracts';
import {
  areRuleBansStopped,
  findCaseByRequest,
  findOpenCase,
  type Reservation,
  reserveCase,
} from '@empirecommunity/bot-db';

import {
  CAPABILITIES,
  cleanReason,
  closeGone,
  type Context,
  isInForce,
  type NoticeDetails,
  oneAtATime,
  type Punished,
  refuse,
  type Refused,
} from './context.js';
import { apply, askDiscord, punished, standing } from './punish.js';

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
      /** `already_muted`: a timeout no case accounts for, which the rule's would replace and might shorten. */
      readonly error: 'module_off' | 'lifted_since' | 'invalid_duration' | 'already_muted';
    };

/** The mute given instead of a ban once automatic bans are stopped. */
export const STOPPED_BAN_MUTE_SECONDS = 86_400;
/** Automatic bans, and mutes apart, in the window of punishments, when the host sets none. */
const RULE_LIMIT = 10;
const LONGEST: Readonly<Record<RulePunishment['kind'], number>> = { mute: 28 * 86_400, ban: 90 * 86_400 };
/** As much as Discord deletes with a ban. */
const MAX_DELETE_SECONDS = 604_800;

// Never the owner or the bot, nor someone above it, and only with a mirror that is fresh.
async function authorizeRule({ authorizer }: Context, request: RulePunishment): Promise<Refused | null> {
  const { guildId, channelId, rule, targetId, kind } = request;
  const outcome = await authorizer.authorize({
    actor: { kind: 'system', origin: rule },
    guildId,
    ...(channelId !== null && { channelId }),
    capability: CAPABILITIES[kind],
    target: { userId: targetId },
  });
  return outcome.allowed ? null : refuse({ error: 'not_allowed', reasonKey: outcome.reasonKey });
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
    void context.staff.tell(guildId, [{ problem: 'over_limit', rule, memberId: targetId }]);
  }
  return refuse({ error: 'limit_reached' });
}

// A stop staff did not hear is told again at the next ban a rule asks for.
async function tellStopped(context: Context, guildId: string, rule: string): Promise<void> {
  context.unheardStops.delete(guildId);
  if (!(await context.staff.tell(guildId, [{ problem: 'bans_stopped', rule }]))) context.unheardStops.add(guildId);
}

// Whatever its own pre-checks would say: a bot that may no longer ban still mutes.
function muteInstead(context: Context, request: RulePunishment): Promise<Punished | RuleRefused> {
  return punishByRule(context, { ...request, kind: 'mute', durationSeconds: STOPPED_BAN_MUTE_SECONDS });
}

// Staff may have lifted the member's other punishment by hand, and nothing noticed it yet.
async function noticeLift(context: Context, { guildId, targetId, kind }: RulePunishment): Promise<Refused | null> {
  const open = await findOpenCase(context.pool, { guildId, targetId, kind: kind === 'ban' ? 'mute' : 'ban' });
  if (!open || open.state === 'pending') return null;
  const inForce = await isInForce(context, open);
  if (inForce === null) return refuse({ error: 'discord_unavailable' });
  if (inForce === false) await closeGone(context, open);
  return null;
}

async function carryOut(context: Context, request: RulePunishment, reason: string): Promise<Punished | RuleRefused> {
  const { guildId, rule, targetId, kind, durationSeconds, message } = request;
  const wanted = { guildId, targetId, kind: kind as PunishmentKind, durationSeconds };
  const held = (await noticeLift(context, request)) ?? (await standing(context, wanted));
  if (held) return held;
  const asked = await askDiscord(context, wanted);
  if (!asked.ok) return asked;
  const { timeoutUntil } = asked;
  if (kind === 'mute' && timeoutUntil && timeoutUntil > (await context.clock())) {
    return { ok: false, error: 'already_muted' };
  }
  // Again, after reads a rate limit may have held: the mirror says what stands now.
  const changed = await authorizeRule(context, request);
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
    punishments: context.limit.rules ?? RULE_LIMIT,
    windowMinutes: context.limit.windowMinutes,
    capability: CAPABILITIES[kind],
  };
  const reserved = await reserveCase(context.pool, reservation);
  if (reserved.status === 'bans_stopped') {
    if (reserved.now) void tellStopped(context, guildId, rule);
    return muteInstead(context, request);
  }
  if (!('case' in reserved)) {
    const { status } = reserved;
    if (status === 'module_off' || status === 'lifted_since') return { ok: false, error: status };
    if (status === 'in_progress') return refuse({ error: 'in_progress', caseNumber: reserved.number });
    if (status === 'open') return refuse({ error: 'already', caseNumber: reserved.number });
    return overLimit(context, request);
  }
  if (reserved.status === 'duplicate') return punished(reserved.case);
  if (reserved.stoppedBans) void tellStopped(context, guildId, rule);
  const done = await apply(context, request, reserved.case, asked.present);
  if (done.state !== 'failed') {
    const problem = done.state === 'applied' ? (`punished_${kind}` as const) : 'unconfirmed';
    void context.staff.tell(guildId, [{ problem, rule, number: done.number, memberId: targetId }]);
  }
  return done;
}

// One case for one message, whichever rule of the module finds it.
const requestIdOf = ({ rule, message }: RulePunishment) => `${rule.split('.')[0]}:${message.id}`;

export async function punishByRule(context: Context, request: RulePunishment): Promise<Punished | RuleRefused> {
  const { guildId, rule, targetId, kind, durationSeconds, deleteMessageSeconds = 0 } = request;
  const reason = cleanReason(request.reason);
  if (reason === null) return refuse({ error: 'invalid_reason' });
  const within = (seconds: number, least: number, most: number) =>
    Number.isInteger(seconds) && seconds >= least && seconds <= most;
  if (!within(durationSeconds, 1, LONGEST[kind]) || !within(deleteMessageSeconds, 0, MAX_DELETE_SECONDS)) {
    return { ok: false, error: 'invalid_duration' };
  }
  const refused = await authorizeRule(context, request);
  if (refused) return refused;
  const made = await findCaseByRequest(context.pool, guildId, requestIdOf(request));
  if (made) return punished(made);
  if (kind === 'ban' && (await areRuleBansStopped(context.pool, guildId))) {
    if (context.unheardStops.has(guildId)) void tellStopped(context, guildId, rule);
    return muteInstead(context, request);
  }
  // Never beside an unban, an unmute or the expiry of the same member.
  return oneAtATime(context, { guildId, targetId }, kind, () => carryOut(context, request, reason));
}
