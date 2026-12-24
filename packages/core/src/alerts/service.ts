import type { Authorize, LostCommand, ModerationStaffPort, ModuleManifest } from '@empirecommunity/bot-contracts';
import {
  type AlertDestination,
  BOT_ROLE,
  type DeclaredNames,
  deleteAbandonedNotices,
  deleteNotices,
  deleteOrdinaryNotices,
  loadActiveGuilds,
  loadAlertDestination,
  loadChannelType,
  loadNoticeGuilds,
  loadWaitingNotices,
  type NoticeCount,
  type NoticeScope,
  type Pool,
  saveAlertChannel,
  takeWaitingNotices,
  type WaitingNotice,
} from '@empirecommunity/bot-db';

import { errorSummary, type Logger } from '../logger.js';
import { auditOf, type Outcome, refuse, requestFor, type Staff } from '../services/staff.js';
import { type AlertLine, declaredNames, identifier, lineOf, listed } from './classify.js';
import { createStaffNotices } from './staff-notices.js';
import { createSuspensionAlerts, type Posted } from './suspensions.js';

/** The staff alert channel and what is posted there (docs/contracts/jobs.md, "Change alerts"). */

const MANAGE = 'core.permissions.manage';
/** Discord's text and announcement channels. */
export const ALERT_CHANNEL_TYPES: readonly number[] = [0, 5];
/** Lost commands kept while a server cannot be told: best effort. */
const MAX_LOST = 100;
/**
 * What the channel, and then the owner, each get to take a post. A summary is posted inside a transaction, which
 * PostgreSQL ends after 60 s idle, and what is posted after that would be posted again: the two together stay under it.
 */
const POST_LIMIT_MS = 15_000;
/** Discord's answers to a direct message that no retry changes: not allowed, and no server in common. */
const REFUSED: ReadonlySet<unknown> = new Set([50007, 50278]);
/** And to a post in a channel: no access, and no such channel. */
const REFUSED_CHANNEL: ReadonlySet<unknown> = new Set([403, 404]);

export type AlertTarget = { readonly channelId: string } | { readonly ownerId: string };

export interface AlertSender {
  /**
   * These lines, in as many messages as they take, mentioning nobody. Rejects when one cannot be posted. Nothing is
   * posted once `signal` aborts.
   */
  send(guildId: string, to: AlertTarget, lines: readonly AlertLine[], signal?: AbortSignal): Promise<void>;
}

export interface AlertService {
  channel(request: {
    readonly guildId: string;
    readonly staff: Staff;
  }): Promise<Outcome<{ channelId: string | null }>>;
  /** Null removes it. `delivered` is false when nothing could be posted in the new channel. */
  setChannel(request: {
    readonly guildId: string;
    readonly channelId: string | null;
    readonly staff: Staff;
  }): Promise<Outcome<{ delivered: boolean }>>;
  /** From the role mirror: these commands now refuse everyone. Kept in memory until posted. */
  lost(guildId: string, commands: readonly LostCommand[]): void;
  /** Posts what is waiting. Never rejects; while a round runs, answers with that round. */
  deliver(): Promise<void>;
  /** What moderation tells staff about temporary bans. */
  readonly staffNotices: ModerationStaffPort;
  /** One line to the alert channel, or to the owner. False when it may still arrive if told again. */
  tell(guildId: string, line: AlertLine): Promise<boolean>;
}

export interface AlertOptions {
  readonly pool: Pool;
  readonly authorize: Authorize;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly sender: AlertSender;
  readonly logger: Logger;
  readonly threshold: number;
  readonly windowMinutes: number;
  readonly now?: () => number;
  /** Ends a post that takes too long, asked once for each place tried; after 15 s when absent. */
  readonly postLimit?: () => AbortSignal;
}

interface Window {
  readonly until: number;
  /** Changes posted one by one. */
  sent: number;
  /** Nothing is read until the window ends: the summary went out, or nobody could be reached. */
  closed?: 'summary' | 'unreachable' | undefined;
  channelFailed: boolean;
}

interface Lost {
  /** The command when one is declared, as a summary counts it. */
  readonly name: string | null;
  readonly line: AlertLine;
  done(): void;
}

interface Context {
  readonly options: AlertOptions;
  readonly declared: DeclaredNames;
  readonly windows: Map<string, Window>;
  readonly lost: Map<string, LostCommand[]>;
  /** Changes of the alert channel in the current window of each server. */
  readonly moves: Map<string, { readonly until: number; count: number }>;
}

// Rejects at the abort too: the library waits out a rate limit before it looks at the signal.
function within(work: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function send(
  context: Context,
  guildId: string,
  to: AlertTarget,
  lines: readonly AlertLine[],
  signal?: AbortSignal,
): Promise<Posted> {
  try {
    const sending = context.options.sender.send(guildId, to, lines, signal);
    await (signal ? within(sending, signal) : sending);
    return 'sent';
  } catch (error) {
    const event = 'channelId' in to ? 'alerts.channel_failed' : 'alerts.owner_failed';
    context.options.logger.warn(event, { guildId, ...errorSummary(error) });
    const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
    const refused = 'channelId' in to ? REFUSED_CHANNEL.has(status) : REFUSED.has(code);
    return refused ? 'refused' : 'failed';
  }
}

const trySend = async (...post: Parameters<typeof send>) => (await send(...post)) === 'sent';

const postLimit = (context: Context) => context.options.postLimit?.() ?? AbortSignal.timeout(POST_LIMIT_MS);

// The channel, or the owner by direct message when there is none or posting there failed.
async function post(context: Context, guildId: string, to: AlertDestination, window: Window, lines: AlertLine[]) {
  const { channelId, ownerId } = to;
  const limit = () => postLimit(context);
  if (channelId !== null && !window.channelFailed) {
    if (await trySend(context, guildId, { channelId }, lines, limit())) return true;
    // Not tried again in this window: a refused request counts against the bot's address.
    window.channelFailed = true;
  }
  // A fresh one: a channel that used up its time still leaves the owner all of theirs.
  return trySend(context, guildId, { ownerId }, lines, limit());
}

function logExpired(context: Context, guildId: string, count: number): void {
  if (count > 0) context.options.logger.warn('alerts.expired', { guildId, count });
}

function summaryOf(total: number, groups: readonly NoticeCount[], minutes: number): AlertLine[] {
  // '' stands for every change under a name nobody declares.
  const counted = new Map<string, { count: number; roles: Set<string> }>();
  for (const { name, dbRole, count } of groups) {
    const label = name === null ? '' : identifier(name);
    const entry = counted.get(label) ?? { count: 0, roles: new Set<string>() };
    entry.count += count;
    entry.roles.add(identifier(dbRole));
    counted.set(label, entry);
  }
  const items = [...counted].map(([name, { count, roles }]) => ({
    key: `core.alerts.${name === '' ? 'summaryUnknown' : 'summaryItem'}`,
    params: { name, times: count, by: listed([...roles], 5) },
  }));
  return [{ key: 'core.alerts.summary', params: { count: total, minutes } }, ...items];
}

const lostPending = (context: Context, guildId: string): Lost[] =>
  (context.lost.get(guildId) ?? []).map((command) => {
    const commandKey = identifier(command.commandKey);
    const ids = listed(command.subjectIds.map(identifier), 20);
    return {
      name: Object.hasOwn(context.declared.command_rule, commandKey) ? commandKey : null,
      line: { key: `core.alerts.lost.${command.subjectType}`, params: { command: commandKey, ids } },
      done() {
        const left = (context.lost.get(guildId) ?? []).filter((one) => one !== command);
        if (left.length > 0) context.lost.set(guildId, left);
        else context.lost.delete(guildId);
      },
    };
  });

interface Round {
  readonly scope: NoticeScope;
  readonly destination: AlertDestination;
  readonly window: Window;
  readonly waiting: readonly WaitingNotice[];
  readonly lost: readonly Lost[];
}

// One summary stands for everything that waits, however much that is.
async function summarize(context: Context, { scope, destination, window, lost }: Round) {
  const { pool, windowMinutes } = context.options;
  const { guildId } = scope;
  const expired = await takeWaitingNotices(pool, scope, async ({ total, groups }) => {
    const counts = lost.map(({ name }) => ({ name, dbRole: BOT_ROLE, count: 1 }));
    const lines = summaryOf(total + lost.length, [...groups, ...counts], windowMinutes);
    const posted = await post(context, guildId, destination, window, lines);
    window.closed = posted ? 'summary' : 'unreachable';
    if (posted) for (const item of lost) item.done();
    return posted;
  });
  logExpired(context, guildId, expired);
}

async function oneByOne(context: Context, { scope, destination, window, waiting, lost }: Round) {
  const { pool } = context.options;
  const { guildId } = scope;
  const items = [
    ...waiting.map((notice) => ({ line: lineOf(notice), done: () => deleteNotices(pool, [notice.id]) })),
    ...lost,
  ];
  for (const [index, item] of items.entries()) {
    if (!(await post(context, guildId, destination, window, [item.line]))) {
      window.closed = 'unreachable';
      // Past its time and tried: dropped.
      const expired = waiting.slice(index).filter((notice) => notice.expired);
      await deleteNotices(
        pool,
        expired.map(({ id }) => id),
      );
      return logExpired(context, guildId, expired.length);
    }
    window.sent += 1;
    await item.done();
  }
}

// Up to the threshold each change has its message; past it, one summary.
async function announce(context: Context, guildId: string) {
  const { pool, threshold, windowMinutes, now = Date.now } = context.options;
  const time = now();
  let window = context.windows.get(guildId);
  if (window && time >= window.until) window = undefined;
  // Nothing is read while the window is closed: what waits stays in the database.
  if (window?.closed) return;
  const scope = { guildId, declared: context.declared, botRole: BOT_ROLE };
  await deleteOrdinaryNotices(pool, scope);
  const destination = await loadAlertDestination(pool, guildId);
  if (!destination) return;
  const room = Math.max(0, threshold - (window?.sent ?? 0));
  const waiting = await loadWaitingNotices(pool, scope, room + 1);
  const lost = lostPending(context, guildId);
  if (waiting.length + lost.length === 0) return;
  window ??= { until: time + windowMinutes * 60_000, sent: 0, channelFailed: false };
  context.windows.set(guildId, window);
  const round = { scope, destination, window, waiting, lost };
  await (waiting.length + lost.length > room ? summarize(context, round) : oneByOne(context, round));
}

// What the mirror lost in a server the bot has left is nobody's to be told of.
async function lostGuilds(context: Context): Promise<string[]> {
  const known = [...context.lost.keys()];
  const active = await loadActiveGuilds(context.options.pool, known);
  for (const guildId of known) if (!active.includes(guildId)) context.lost.delete(guildId);
  return active;
}

function deliveryOf(context: Context): AlertService['deliver'] {
  const { pool, logger } = context.options;
  let running: Promise<void> | null = null;
  const suspensions = createSuspensionAlerts({
    ...context.options,
    send: (guildId, to, line) => send(context, guildId, to, [line], postLimit(context)),
  });
  const round = async () => {
    try {
      await suspensions();
    } catch (error) {
      logger.warn('alerts.failed', errorSummary(error));
    }
    try {
      const guilds = new Set([...(await loadNoticeGuilds(pool)), ...(await lostGuilds(context))]);
      for (const guildId of guilds) {
        try {
          await announce(context, guildId);
        } catch (error) {
          logger.warn('alerts.failed', { guildId, ...errorSummary(error) });
        }
      }
      // Expiry comes after delivery: what waited has had its chance.
      for (const { guildId, count } of await deleteAbandonedNotices(pool)) logExpired(context, guildId, count);
    } catch (error) {
      logger.warn('alerts.failed', errorSummary(error));
    }
  };
  return () =>
    (running ??= round().finally(() => {
      running = null;
    }));
}

// One at a time for each server: the limit on moves holds, and each move is told to the channel the one before it set.
function perServer() {
  const last = new Map<string, Promise<unknown>>();
  return <Result>(guildId: string, work: () => Promise<Result>): Promise<Result> => {
    const next = (last.get(guildId) ?? Promise.resolve()).then(work);
    last.set(
      guildId,
      next.catch(() => undefined),
    );
    return next;
  };
}

function channelOf(context: Context): Pick<AlertService, 'channel' | 'setChannel'> {
  const { pool, authorize } = context.options;
  const denied = async (guildId: string, staff: Staff) => {
    const decision = await authorize(requestFor(guildId, staff, MANAGE));
    return decision.allowed ? null : ({ ok: false, reasonKey: decision.reasonKey } as const);
  };

  // Where alerts went until now hears of the change first, so that moving them never goes unnoticed. The new place
  // hears of it too: the channel, or the owner when the channel was removed.
  const tellOfMove = async (guildId: string, before: AlertDestination, channelId: string | null, by: string) => {
    const line: AlertLine =
      channelId === null
        ? { key: 'core.alerts.removed', params: { by } }
        : { key: 'core.alerts.moved', params: { channel: channelId, by } };
    const toOwner = (told: AlertLine) => trySend(context, guildId, { ownerId: before.ownerId }, [told]);
    const heard = before.channelId !== null && (await trySend(context, guildId, { channelId: before.channelId }, [line]));
    if (channelId === null) return toOwner(line);
    if (!heard) await toOwner(line);
    if (await trySend(context, guildId, { channelId }, [line])) return true;
    await toOwner({ key: 'core.alerts.unreachable', params: { channel: channelId } });
    return false;
  };

  // Each move posts messages, the owner's inbox included: a server gets as many per window as other changes do.
  const movesOf = (guildId: string) => {
    const { windowMinutes, now = Date.now } = context.options;
    const time = now();
    const current = context.moves.get(guildId);
    if (current && time < current.until) return current;
    const started = { until: time + windowMinutes * 60_000, count: 0 };
    context.moves.set(guildId, started);
    return started;
  };

  const move: AlertService['setChannel'] = async ({ guildId, channelId, staff }) => {
    const refused = await denied(guildId, staff);
    if (refused) return refused;
    // The bot posts there: never a channel of another server, whatever the menu sent.
    const type = channelId === null ? null : await loadChannelType(pool, guildId, channelId);
    if (channelId !== null && (type === null || !ALERT_CHANNEL_TYPES.includes(type))) return refuse('unknown_entry');
    const before = await loadAlertDestination(pool, guildId);
    if (!before) return refuse('permissions_unavailable');
    const moves = movesOf(guildId);
    // The owner is never held: they can always take the alerts back.
    const held = staff.actor.userId !== before.ownerId && moves.count >= context.options.threshold;
    if (held && channelId !== before.channelId) return refuse('alerts_too_often');
    if (!(await saveAlertChannel(pool, auditOf(guildId, staff, MANAGE), channelId))) {
      return { ok: true, delivered: true };
    }
    moves.count += 1;
    const delivered = await tellOfMove(guildId, before, channelId, staff.actor.userId);
    const window = context.windows.get(guildId);
    if (window) {
      // What failed was the channel before this one.
      window.channelFailed = false;
      // A channel that takes messages ends the silence of nobody being reachable, not that after a summary.
      if (channelId !== null && delivered && window.closed === 'unreachable') window.closed = undefined;
    }
    return { ok: true, delivered };
  };
  const inTurn = perServer();

  return {
    async channel({ guildId, staff }) {
      const refused = await denied(guildId, staff);
      if (refused) return refused;
      return { ok: true, channelId: (await loadAlertDestination(pool, guildId))?.channelId ?? null };
    },

    setChannel: (request) => inTurn(request.guildId, () => move(request)),
  };
}

// Apart from the volume of the change alerts, like the other things staff are told of once.
function tellingOf(context: Context): AlertService['tell'] {
  const { pool, logger } = context.options;
  const to = (guildId: string, target: AlertTarget, line: AlertLine) =>
    send(context, guildId, target, [line], postLimit(context));
  return async (guildId, line) => {
    try {
      const destination = await loadAlertDestination(pool, guildId);
      if (!destination) return false;
      const { channelId, ownerId } = destination;
      const channel = channelId === null ? 'refused' : await to(guildId, { channelId }, line);
      if (channel === 'sent') return true;
      const owner = await to(guildId, { ownerId }, line);
      // Refused by both is done: no retry would get through.
      return owner === 'sent' || (owner === 'refused' && channel === 'refused');
    } catch (error) {
      logger.warn('alerts.failed', { guildId, ...errorSummary(error) });
      return false;
    }
  };
}

export function createAlertService(options: AlertOptions): AlertService {
  const declared = declaredNames(options.manifests);
  const context: Context = { options, declared, windows: new Map(), lost: new Map(), moves: new Map() };
  return {
    ...channelOf(context),
    lost(guildId, commands) {
      if (commands.length === 0) return;
      const waiting = [...(context.lost.get(guildId) ?? []), ...commands];
      context.lost.set(guildId, waiting.slice(-MAX_LOST));
    },
    deliver: deliveryOf(context),
    tell: tellingOf(context),
    staffNotices: createStaffNotices({
      ...options,
      send: (guildId, to, lines) => send(context, guildId, to, lines, postLimit(context)),
    }),
  };
}
