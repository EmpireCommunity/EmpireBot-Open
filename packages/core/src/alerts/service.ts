import type { Authorize, LostCommand, ModuleManifest } from '@empirecommunity/bot-contracts';
import {
  type AlertDestination,
  BOT_ROLE,
  deleteExpiredNotices,
  deleteNotices,
  loadAlertDestination,
  loadChannelType,
  loadNoticeGuilds,
  loadNotices,
  type Pool,
  saveAlertChannel,
} from '@empirecommunity/bot-db';

import { errorSummary, type Logger } from '../logger.js';
import { auditOf, type Outcome, refuse, requestFor, type Staff } from '../services/staff.js';
import { type AlertCatalog, alertCatalogOf, type AlertLine, classify, identifier, listed } from './classify.js';

/** The staff alert channel and what is posted there (docs/contracts/jobs.md, "Change alerts"). */

const MANAGE = 'core.permissions.manage';
/** Discord's text and announcement channels. */
export const ALERT_CHANNEL_TYPES: readonly number[] = [0, 5];
/** Read at once of one server; what is left is read in a later round. */
const BATCH = 1000;
/** Lost commands kept while a server cannot be told: best effort. */
const MAX_LOST = 100;

export type AlertTarget = { readonly channelId: string } | { readonly ownerId: string };

export interface AlertSender {
  /** These lines, in as many messages as they take, mentioning nobody. Rejects when one cannot be posted. */
  send(guildId: string, to: AlertTarget, lines: readonly AlertLine[]): Promise<void>;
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
}

interface Window {
  readonly until: number;
  /** Changes posted one by one. */
  sent: number;
  /** Nothing more is posted until the window ends: the summary went out, or nobody could be reached. */
  closed: boolean;
  channelFailed: boolean;
}

interface Pending {
  readonly names: readonly string[];
  readonly by: string;
  readonly line: AlertLine;
  done(): Promise<void>;
}

interface Context {
  readonly options: AlertOptions;
  readonly windows: Map<string, Window>;
  readonly lost: Map<string, LostCommand[]>;
  /** Changes of the alert channel in the current window of each server. */
  readonly moves: Map<string, { readonly until: number; count: number }>;
}

async function trySend(context: Context, guildId: string, to: AlertTarget, lines: readonly AlertLine[]) {
  try {
    await context.options.sender.send(guildId, to, lines);
    return true;
  } catch (error) {
    const event = 'channelId' in to ? 'alerts.channel_failed' : 'alerts.owner_failed';
    context.options.logger.warn(event, { guildId, ...errorSummary(error) });
    return false;
  }
}

// The channel, or the owner by direct message when there is none or posting there failed.
async function post(context: Context, guildId: string, to: AlertDestination, window: Window, lines: AlertLine[]) {
  const { channelId, ownerId } = to;
  if (channelId !== null && !window.channelFailed) {
    if (await trySend(context, guildId, { channelId }, lines)) return true;
    // Not tried again in this window: a refused request counts against the bot's address.
    window.channelFailed = true;
  }
  return trySend(context, guildId, { ownerId }, lines);
}

function summaryOf(pending: readonly Pending[], minutes: number): AlertLine[] {
  // '' stands for every change under a name nobody declares.
  const counted = new Map<string, { count: number; roles: Set<string> }>();
  for (const { names, by } of pending) {
    for (const name of new Set(names.length > 0 ? names : [''])) {
      const entry = counted.get(name) ?? { count: 0, roles: new Set<string>() };
      entry.count += 1;
      entry.roles.add(by);
      counted.set(name, entry);
    }
  }
  const items = [...counted].map(([name, { count, roles }]) => ({
    key: `core.alerts.${name === '' ? 'summaryUnknown' : 'summaryItem'}`,
    params: { name, times: count, by: listed([...roles], 5) },
  }));
  return [{ key: 'core.alerts.summary', params: { count: pending.length, minutes } }, ...items];
}

const lostPending = (context: Context, guildId: string, catalog: AlertCatalog): Pending[] =>
  (context.lost.get(guildId) ?? []).map((command) => {
    const commandKey = identifier(command.commandKey);
    const ids = listed(command.subjectIds.map(identifier), 20);
    return {
      names: catalog.commands.has(commandKey) ? [commandKey] : [],
      by: BOT_ROLE,
      line: { key: `core.alerts.lost.${command.subjectType}`, params: { command: commandKey, ids } },
      async done() {
        const left = (context.lost.get(guildId) ?? []).filter((one) => one !== command);
        if (left.length > 0) context.lost.set(guildId, left);
        else context.lost.delete(guildId);
      },
    };
  });

// Notices of what is not announced are dropped at once; the rest wait to be posted.
async function readPending(context: Context, guildId: string, catalog: AlertCatalog) {
  const { pool } = context.options;
  const notices = await loadNotices(pool, guildId, BATCH);
  const judged = notices.map((notice) => ({ id: notice.id, ...classify(notice, catalog) }));
  await deleteNotices(
    pool,
    judged.filter(({ sensitive }) => !sensitive).map(({ id }) => id),
  );
  const waiting = judged
    .filter(({ sensitive }) => sensitive)
    .map(({ id, names, by, line }): Pending => ({ names, by, line, done: () => deleteNotices(pool, [id]) }));
  return [...waiting, ...lostPending(context, guildId, catalog)];
}

// Up to the threshold each change has its message; past it, one summary stands for all that wait in the window.
async function announce(context: Context, guildId: string, pending: readonly Pending[]) {
  const { pool, threshold, windowMinutes, now = Date.now } = context.options;
  const time = now();
  let window = context.windows.get(guildId);
  if (window && time >= window.until) window = undefined;
  if (pending.length === 0 || window?.closed) return;
  const destination = await loadAlertDestination(pool, guildId);
  if (!destination) return;
  window ??= { until: time + windowMinutes * 60_000, sent: 0, closed: false, channelFailed: false };
  context.windows.set(guildId, window);
  if (window.sent + pending.length > threshold) {
    const posted = await post(context, guildId, destination, window, summaryOf(pending, windowMinutes));
    window.closed = true;
    if (posted) for (const item of pending) await item.done();
    return;
  }
  for (const item of pending) {
    if (!(await post(context, guildId, destination, window, [item.line]))) {
      window.closed = true;
      return;
    }
    window.sent += 1;
    await item.done();
  }
}

function deliveryOf(context: Context): AlertService['deliver'] {
  const { pool, logger, manifests } = context.options;
  const catalog = alertCatalogOf(manifests);
  let running: Promise<void> | null = null;
  const round = async () => {
    try {
      await deleteExpiredNotices(pool);
      const guilds = new Set([...(await loadNoticeGuilds(pool)), ...context.lost.keys()]);
      for (const guildId of guilds) {
        try {
          await announce(context, guildId, await readPending(context, guildId, catalog));
        } catch (error) {
          logger.warn('alerts.failed', { guildId, ...errorSummary(error) });
        }
      }
    } catch (error) {
      logger.warn('alerts.failed', errorSummary(error));
    }
  };
  return () =>
    (running ??= round().finally(() => {
      running = null;
    }));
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

  return {
    async channel({ guildId, staff }) {
      const refused = await denied(guildId, staff);
      if (refused) return refused;
      return { ok: true, channelId: (await loadAlertDestination(pool, guildId))?.channelId ?? null };
    },

    async setChannel({ guildId, channelId, staff }) {
      const refused = await denied(guildId, staff);
      if (refused) return refused;
      // The bot posts there: never a channel of another server, whatever the menu sent.
      const type = channelId === null ? null : await loadChannelType(pool, guildId, channelId);
      if (channelId !== null && (type === null || !ALERT_CHANNEL_TYPES.includes(type))) return refuse('unknown_entry');
      const before = await loadAlertDestination(pool, guildId);
      if (!before) return refuse('permissions_unavailable');
      const moves = movesOf(guildId);
      if (moves.count >= context.options.threshold && channelId !== before.channelId) return refuse('alerts_too_often');
      if (!(await saveAlertChannel(pool, auditOf(guildId, staff, MANAGE), channelId))) {
        return { ok: true, delivered: true };
      }
      moves.count += 1;
      // What failed was the channel before this one.
      const window = context.windows.get(guildId);
      if (window) window.channelFailed = false;
      return { ok: true, delivered: await tellOfMove(guildId, before, channelId, staff.actor.userId) };
    },
  };
}

export function createAlertService(options: AlertOptions): AlertService {
  const context: Context = { options, windows: new Map(), lost: new Map(), moves: new Map() };
  return {
    ...channelOf(context),
    lost(guildId, commands) {
      if (commands.length === 0) return;
      const waiting = [...(context.lost.get(guildId) ?? []), ...commands];
      context.lost.set(guildId, waiting.slice(-MAX_LOST));
    },
    deliver: deliveryOf(context),
  };
}
