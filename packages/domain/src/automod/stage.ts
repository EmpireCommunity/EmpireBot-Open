import { createHmac, randomBytes } from 'node:crypto';

import type {
  CallResult,
  GuardedMessage,
  MessageAction,
  ModerationStaffPort,
  Removal,
  StaffNotice,
} from '@empirecommunity/bot-contracts';
import { createMemberWindows, errorSummary, type Logger } from '@empirecommunity/bot-core';

import type { ModerationService } from '../moderation/service.js';
import type { RulePunishment } from '../moderation/rule.js';
import {
  AUTOMOD_MUTE_SECONDS,
  type AutomodSettings,
  BAIT_BAN_SECONDS,
  inBait,
  isExempt,
  judge,
  KEEP_MS,
  MIN_REPEATED_LENGTH,
  type RuleName,
  type Seen,
  type Verdict,
} from './rules.js';

/**
 * The guard stage of automod: what counts a new message, decides, and hands the action queue what to delete and whom to
 * punish (docs/contracts/messages.md). The text of a message stops at its hash.
 */

/** An action not started this long after its message is not taken. */
export const LATE_MS = 60_000;
/** A channel that refused a delete is not tried again for this long. */
export const REFUSED_CHANNEL_MS = 10 * 60_000;
/** Delete requests a second for the bot, and for one server of them. A bulk delete is one. */
export const DELETE_LIMITS = { total: 20, perServer: 4 };
/** As much as Discord deletes with a bait ban: the member's last day. */
const BAN_DELETE_SECONDS = 86_400;
const DELETE_CALL_MS = 10_000;
const BULK_MAX = 100;
/** After this a batch of follow-ups is no longer added to: its action may have found no room in the queue. */
const BATCH_MS = 10_000;
/** Of each server apart, so that a raid on one never makes another forget whom it punished. */
const MAX_TRIGGERED = 4000;

export const ORIGINS = { bait: 'automod.bait', flood: 'automod.flood', repeated: 'automod.repeated' } as const;

/** What an action keeps of a message: neither its text nor the hash of it. */
type Ref = Pick<Seen, 'channelId' | 'messageId' | 'at'>;
type Acted = Omit<Verdict, 'counted'> & { readonly counted: readonly Ref[] };

const refOf = ({ channelId, messageId, at }: Seen): Ref => ({ channelId, messageId, at });

export class LateAction extends Error {
  override readonly name = 'LateAction';
}

export interface AutomodDependencies {
  /** Null while they cannot be read: nothing is done then. */
  readonly settings: (guildId: string) => Promise<AutomodSettings | null>;
  readonly isStaff: (guildId: string, userId: string, held: readonly string[]) => Promise<boolean>;
  readonly punishByRule: ModerationService['punishByRule'];
  /** One request: a bulk delete for two or more. */
  readonly deleteMessages: (
    guildId: string,
    channelId: string,
    messageIds: readonly string[],
    options: { readonly reason: string; readonly signal: AbortSignal },
  ) => Promise<CallResult>;
  /** Whether the bait channel still is one, the quiet day apart. */
  readonly baitQualifies: (guildId: string, channelId: string, settings: AutomodSettings) => Promise<boolean>;
  readonly staff: ModerationStaffPort;
  /** The fixed reason of a rule, in the server's language: never anything of a message. */
  readonly reason: (guildId: string, rule: RuleName) => Promise<string>;
  readonly notice: RulePunishment['notice'];
  /** A deletion that punished nobody, for the audit log. */
  readonly audit: (guildId: string, rule: string, userId: string) => Promise<void>;
  readonly logger: Logger;
  /** How long an alert of one rule is not repeated. */
  readonly windowMinutes: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

// At most so many requests in each second; whoever is over waits for the next.
function createDeleteBudget(now: () => number, sleep: (ms: number) => Promise<void>) {
  let second = 0;
  let total = 0;
  const servers = new Map<string, number>();
  return async (guildId: string): Promise<void> => {
    for (;;) {
      const time = now();
      const current = Math.floor(time / 1000);
      if (current !== second) {
        second = current;
        total = 0;
        servers.clear();
      }
      const own = servers.get(guildId) ?? 0;
      if (total < DELETE_LIMITS.total && own < DELETE_LIMITS.perServer) {
        total += 1;
        servers.set(guildId, own + 1);
        return;
      }
      await sleep((current + 1) * 1000 - time);
    }
  };
}

const actionOf = (settings: AutomodSettings, rule: RuleName) => {
  if (rule !== 'bait') {
    const { action, mute } = settings[rule];
    return action === 'mute' ? { kind: 'mute' as const, seconds: AUTOMOD_MUTE_SECONDS[mute] } : null;
  }
  const { action, mute, ban } = settings.bait;
  return action === 'ban'
    ? { kind: 'ban' as const, seconds: BAIT_BAN_SECONDS[ban] }
    : { kind: 'mute' as const, seconds: AUTOMOD_MUTE_SECONDS[mute] };
};

/** Who and what an action punishes for. */
type Target = Pick<GuardedMessage, 'guildId' | 'channelId' | 'authorId' | 'messageId' | 'postedAt'>;

// Outside `check`, so that the closure holds nothing of the message.
const forgetting = (members: Map<string, { readonly decided: unknown }>, authorId: string, decided: unknown) => () => {
  if (members.get(authorId)?.decided === decided) members.delete(authorId);
};

export function createAutomodStage(deps: AutomodDependencies) {
  const { now = Date.now, sleep = pause, logger } = deps;
  // Made at each start and never stored: a hash says only that two texts are the same, and only to this process.
  const key = randomBytes(32);
  const hashOf = (content: string | null) => {
    const text = content?.trim() ?? '';
    return [...text].length < MIN_REPEATED_LENGTH ? null : createHmac('sha256', key).update(text).digest('base64');
  };
  const windows = createMemberWindows<Seen>(KEEP_MS);
  /** Members who triggered a rule: until when what they post is only deleted, once it is known they are acted on. */
  type Held = { readonly until: number; readonly decided: Promise<Acted | null> };
  const triggered = new Map<string, Map<string, Held>>();
  const refused = new Map<string, number>();
  const batches = new Map<string, { readonly since: number; readonly messages: Ref[] }>();
  const told = new Map<string, number>();
  const take = createDeleteBudget(now, sleep);

  // Once per rule and alert window.
  const alert = (guildId: string, notice: StaffNotice & { readonly problem: 'bait_unqualified' | 'missing_permission' }) => {
    const once = `${guildId}:${notice.problem}:${notice.rule}`;
    if ((told.get(once) ?? 0) > now()) return;
    told.set(once, now() + deps.windowMinutes * 60_000);
    void deps.staff.tell(guildId, [notice]).then((heard) => {
      if (!heard) told.delete(once);
    });
  };

  /** What was removed; a channel that refused is left alone for a while. */
  async function remove(guildId: string, rule: RuleName, messages: readonly Ref[]): Promise<Removal['messages']> {
    const channels = new Map<string, string[]>();
    for (const { channelId, messageId } of messages) {
      channels.set(channelId, [...(channels.get(channelId) ?? []), messageId]);
    }
    const removed: { channelId: string; messageId: string }[] = [];
    for (const [channelId, ids] of channels) {
      if ((refused.get(channelId) ?? 0) > now()) continue;
      for (let from = 0; from < ids.length; from += BULK_MAX) {
        const batch = ids.slice(from, from + BULK_MAX);
        await take(guildId);
        const signal = AbortSignal.timeout(DELETE_CALL_MS);
        const result = await deps
          .deleteMessages(guildId, channelId, batch, { reason: ORIGINS[rule], signal })
          .catch(() => 'unknown' as const);
        if (result === 'refused') {
          refused.set(channelId, now() + REFUSED_CHANNEL_MS);
          alert(guildId, { problem: 'missing_permission', rule: ORIGINS[rule] });
          break;
        }
        if (result === 'done') removed.push(...batch.map((messageId) => ({ channelId, messageId })));
      }
    }
    return removed;
  }

  /** Whether somebody was punished for this, now or already. */
  async function punish(message: Target, rule: RuleName, settings: AutomodSettings): Promise<boolean> {
    const action = actionOf(settings, rule);
    if (!action) return false;
    const { guildId, channelId, authorId, messageId, postedAt } = message;
    try {
      const outcome = await deps.punishByRule({
        guildId,
        channelId,
        rule: ORIGINS[rule],
        targetId: authorId,
        message: { id: messageId, postedAt: new Date(postedAt) },
        kind: action.kind,
        durationSeconds: action.seconds,
        ...(action.kind === 'ban' && { deleteMessageSeconds: BAN_DELETE_SECONDS }),
        reason: await deps.reason(guildId, rule),
        notice: deps.notice,
      });
      if (outcome.ok) return outcome.state !== 'failed';
      if (outcome.error === 'bot_cannot') alert(guildId, { problem: 'missing_permission', rule: ORIGINS[rule] });
      return outcome.error === 'already' || outcome.error === 'in_progress';
    } catch (error) {
      logger.warn('automod.not_punished', { guildId, ...errorSummary(error) });
      return false;
    }
  }

  // Checked when the action leaves its queue, not when it entered.
  const inTime = (postedAt: number, work: () => Promise<Removal | undefined>): MessageAction => () =>
    now() - postedAt > LATE_MS ? Promise.reject(new LateAction()) : work();

  const removal = (rule: RuleName, messages: Removal['messages']): Removal | undefined =>
    messages.length > 0 ? { rule: ORIGINS[rule], messages } : undefined;

  const act = (message: GuardedMessage, verdict: Acted, settings: AutomodSettings) => {
    // Picked here: the action must not hold the message, whose text would wait with it.
    const { guildId, channelId, authorId, messageId, postedAt } = message;
    const target: Target = { guildId, channelId, authorId, messageId, postedAt };
    const { rule, counted } = verdict;
    return inTime(postedAt, async () => {
      // Deleted whatever becomes of the punishment, a ban turned into a mute included.
      const removed = await remove(guildId, rule, counted);
      if (!(await punish(target, rule, settings))) {
        // What was deleted still reaches the record stage when the audit cannot be written.
        await deps.audit(guildId, ORIGINS[rule], authorId).catch((error: unknown) => {
          logger.warn('automod.not_audited', { guildId, ...errorSummary(error) });
        });
      }
      return removal(rule, removed);
    });
  };

  /** What is done about a rule that matched: nothing to staff, and nothing in a bait that stopped being one. */
  async function decide(
    message: GuardedMessage,
    matched: Verdict,
    settings: AutomodSettings,
    seen: readonly Seen[],
    current: Seen,
  ): Promise<Acted | null> {
    const { guildId, authorId, authorRoleIds } = message;
    const bare = (verdict: Verdict | null) => verdict && { ...verdict, counted: verdict.counted.map(refOf) };
    if (await deps.isStaff(guildId, authorId, authorRoleIds ?? [])) return null;
    const bait = settings.bait.channelId;
    if (matched.rule !== 'bait' || bait === null || (await deps.baitQualifies(guildId, bait, settings))) {
      return bare(matched);
    }
    alert(guildId, { problem: 'bait_unqualified', rule: ORIGINS.bait, channelId: bait });
    // The other rules still look at the message.
    return bare(judge({ ...settings, bait: { ...settings.bait, channelId: null } }, seen, current));
  }

  // Follow-ups wait together, one request a channel: a raid does not fill the action queue with single deletes.
  function followUp(guildId: string, rule: RuleName, current: Seen): MessageAction | null {
    const key = `${guildId}:${current.channelId}:${rule}`;
    const held = batches.get(key);
    if (held && now() - held.since < BATCH_MS && held.messages.length < BULK_MAX) {
      held.messages.push(refOf(current));
      return null;
    }
    const batch = { since: now(), messages: [refOf(current)] };
    batches.set(key, batch);
    const forget = () => {
      if (batches.get(key) === batch) batches.delete(key);
    };
    const action = async () => {
      forget();
      const fresh = batch.messages.filter(({ at }) => now() - at <= LATE_MS);
      if (fresh.length === 0) throw new LateAction();
      return removal(rule, await remove(guildId, rule, fresh));
    };
    return Object.assign(action, { dropped: forget });
  }

  async function check(message: GuardedMessage): Promise<MessageAction | null> {
    const { guildId, authorId, messageId, channelId, postedAt } = message;
    const settings = await deps.settings(guildId);
    if (!settings) return null;
    if (isExempt(settings, message)) {
      // An exempt channel or category over the bait leaves it dead: staff are told.
      const place = { ...settings, exemptRoleIds: [] };
      if (inBait(settings, message) && isExempt(place, { ...message, authorRoleIds: [] })) {
        const bait = settings.bait.channelId ?? channelId;
        alert(guildId, { problem: 'bait_unqualified', rule: ORIGINS.bait, channelId: bait });
      }
      return null;
    }
    // Delivered again: it is counted once.
    if (windows.has(guildId, authorId, (one) => one.messageId === messageId)) return null;
    const { threadParentId } = message;
    const current: Seen = { messageId, channelId, threadParentId, at: postedAt, text: hashOf(message.content) };
    const members = triggered.get(guildId) ?? new Map<string, Held>();
    triggered.set(guildId, members);
    const seen = windows.add(guildId, authorId, current);

    let held = members.get(authorId);
    // The window of a counting rule that this post, in the bait, goes past: the bait punishes on its own.
    let passed: { readonly held: Held; readonly rule: RuleName } | undefined;
    while (held && postedAt < held.until) {
      const acted = await held.decided;
      if (!acted || acted.rule === 'bait' || !inBait(settings, current)) {
        return acted && followUp(guildId, acted.rule, current);
      }
      const newer = members.get(authorId);
      if (newer === held) {
        passed = { held, rule: acted.rule };
        break;
      }
      held = newer;
    }
    const matched = judge(settings, seen, current);
    if (!matched) return null;
    // Taken before any wait: what the member posts meanwhile punishes nobody a second time.
    const decided = decide(message, matched, settings, seen, current);
    members.set(authorId, { until: postedAt + matched.seconds * 1000, decided });
    const [oldest] = members.keys();
    if (members.size > MAX_TRIGGERED && oldest !== undefined) members.delete(oldest);

    const verdict = await decided.catch((error: unknown) => {
      members.delete(authorId);
      throw error;
    });
    if (!verdict) {
      members.delete(authorId);
      return null;
    }
    // A bait that stopped being one leaves the open window as it was.
    if (passed && verdict.rule !== 'bait') {
      members.set(authorId, passed.held);
      return followUp(guildId, passed.rule, current);
    }
    // A rule that took over from the bait has a window of its own.
    members.set(authorId, { until: postedAt + verdict.seconds * 1000, decided });
    // The settings the verdict was reached with: a bait that did not qualify is not punished as one. With no room for
    // the action the member is not one who triggered: their next message is judged again.
    return Object.assign(act(message, verdict, settings), { dropped: forgetting(members, authorId, decided) });
  }

  return { check, stop: () => windows.stop() };
}
