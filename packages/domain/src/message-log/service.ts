import type { Authorize, LogViewPort, RecordedEvent, ServerView } from '@empirecommunity/bot-contracts';
import type { AlertLine, AlertService, ConfigurationService, Logger, Outcome, Staff } from '@empirecommunity/bot-core';
import {
  auditedRead,
  databaseNow,
  findLoggedMessage,
  listLogged,
  type ListedMessage,
  loadHiddenChannels,
  loadLoggedMessage,
  loadMessageLogRetentionDays,
  type LogFilter,
  type LoggedMessage,
  type LoggedPlace,
  loggedPlaces,
  type LogRead,
  type Pool,
  refusedForLimit,
  writeMessageLog,
} from '@empirecommunity/bot-db';

import { accessOf, type Access, everyoneSees, isSkipped, type Skipped } from './access.js';
import { createNotices } from './notices.js';

/**
 * The message log for staff and for the pipeline (docs/contracts/messages.md). Every read is checked against Discord as
 * it is then, audited and counted before anything is answered.
 */

const MODULE = 'message-log';
const READ = 'message-log.read';
const DISCORD_MS = 10_000;
export const LOG_PAGE_SIZE = 10;
// shortcut: each thread costs a read of Discord; past these, newest first, a thread is left out for all but the owner
// and administrators. Read the active threads at once if a server comes near it.
export const MAX_THREAD_CHECKS = 50;

/** The keys the database reads as stored (messages.md, "Settings"). */
export interface LogSettings extends Skipped {
  readonly privacyPolicyUrl: string;
  /** When a channel last became recorded: what was posted before is not stored. */
  readonly recordedSince?: string | undefined;
}

export type SettingsChange = Partial<
  Pick<LogSettings, 'privacyPolicyUrl' | 'noticeChannelId' | 'ignoredChannelIds'>
>;

export interface SettingsView {
  readonly revision: number;
  readonly settings: LogSettings;
  readonly retentionDays: number;
  /** Whether the bot asked Discord for message content: without it nothing is stored. */
  readonly messageContent: boolean;
  /** Channels the bot cannot see: the log does not cover them. */
  readonly hidden: readonly string[];
  /** Of the channels named in the settings, those still there. */
  readonly present: ReadonlySet<string>;
  readonly noticeSeenByAll: boolean;
}

export interface MessageLogService {
  show(request: { guildId: string; staff: Staff; messageId: string }): Promise<Outcome<{ message: LoggedMessage }>>;
  list(request: {
    guildId: string;
    staff: Staff;
    userId?: string | undefined;
    channelId?: string | undefined;
    page: number;
  }): Promise<Outcome<{ total: number; messages: readonly ListedMessage[] }>>;
  settings(request: { guildId: string; staff: Staff }): Promise<Outcome<SettingsView>>;
  /** Writes what changed over the settings of the revision the screen read. */
  configure(request: { guildId: string; staff: Staff; revision: number; change: SettingsChange }): Promise<Outcome>;
  /** The record stage of the pipeline. */
  record(events: readonly RecordedEvent[]): Promise<void>;
  dropped(guildId: string, count: number): void;
  /** Sends the notices that wait, ahead of their time. */
  flushNotices(): Promise<void>;
  stop(): void;
}

export interface MessageLogOptions {
  readonly pool: Pool;
  readonly authorize: Authorize;
  readonly configuration: Pick<
    ConfigurationService,
    'isModuleEnabled' | 'readSettings' | 'viewSettings' | 'writeSettings'
  >;
  readonly view: LogViewPort;
  readonly alerts: Pick<AlertService, 'tell'>;
  /** One message of these lines in a channel of the server, mentioning nobody. */
  readonly post: (guildId: string, channelId: string, lines: readonly AlertLine[]) => Promise<void>;
  readonly messageContent: boolean;
  readonly logger: Logger;
}

const fail = (reasonKey: string) => ({ ok: false, reasonKey }) as const;

// Only a member reads the log: `refusal` turns anyone else away first.
function readerOf({ actor }: Pick<Staff, 'actor'>): string {
  if (actor.kind !== 'member') throw new Error('a read of the log is by a member');
  return actor.userId;
}
const NOT_FOUND = fail('message-log.errors.not_found');

export function createMessageLogService(options: MessageLogOptions): MessageLogService {
  const { pool, configuration, view, alerts, logger } = options;

  const settingsOf = async (guildId: string) =>
    (await configuration.readSettings({ guildId, moduleId: MODULE })).value as unknown as LogSettings;

  const notices = createNotices({
    view,
    logger,
    post: options.post,
    unposted: (guildId, channelId) =>
      alerts.tell(guildId, { key: 'message-log.alerts.notices', params: { channel: channelId } }),
    settingsOf: async (guildId) =>
      (await configuration.isModuleEnabled({ guildId, moduleId: MODULE })) ? settingsOf(guildId) : null,
  });

  const refusal = async (guildId: string, { actor, interaction, channelId }: Staff, capability: string) => {
    if (actor.kind !== 'member') return fail('errors.permissions_unavailable');
    const request = { guildId, capability, actor, ...(interaction && { interaction }), ...(channelId && { channelId }) };
    const decision = await options.authorize(request);
    return decision.allowed ? null : fail(decision.reasonKey);
  };

  const serverOf = (guildId: string) => view.view(guildId, AbortSignal.timeout(DISCORD_MS));

  // What a member may read of the server, from their roles as Discord delivered them with what they did.
  function accessFor(guildId: string, server: ServerView, { actor, interaction }: Staff) {
    if (!interaction) throw new Error('a read of the log comes from Discord');
    return accessOf(server, { guildId, userId: readerOf({ actor }), roleIds: interaction.actorRoleIds });
  }

  // What the reader may see of the server now.
  async function reading(guildId: string, staff: Staff) {
    const [now, server, settings] = await Promise.all([databaseNow(pool), serverOf(guildId), settingsOf(guildId)]);
    return { now, server, settings, access: accessFor(guildId, server, staff) };
  }

  const threadThere = (guildId: string, threadId: string) =>
    view.threadExists(guildId, threadId, AbortSignal.timeout(DISCORD_MS));

  async function readable(guildId: string, server: ServerView, settings: Skipped, access: Access, place: LoggedPlace) {
    const { channelId, parentChannelId } = place;
    if (isSkipped(server, settings, channelId, parentChannelId)) return false;
    if (!access.may(parentChannelId ?? channelId)) return false;
    return parentChannelId === null || access.everything || threadThere(guildId, channelId);
  }

  async function limited({ guildId, readerId }: LogRead, first: boolean) {
    if (first) await alerts.tell(guildId, { key: 'message-log.alerts.limit', params: { member: readerId } });
    return fail('message-log.errors.limit');
  }

  async function audited<Result>(
    read: LogRead,
    load: Parameters<typeof auditedRead<Result>>[2],
    refused?: 'channel',
  ) {
    const outcome = await auditedRead(pool, read, load, refused);
    return outcome.limited ? limited(read, outcome.first) : ({ ok: true, result: outcome.result } as const);
  }

  return {
    async show({ guildId, staff, messageId }) {
      const denied = await refusal(guildId, staff, READ);
      if (denied) return denied;
      const read: LogRead = { guildId, readerId: readerOf(staff), target: { kind: 'message', id: messageId } };
      // Before Discord is asked, so that a refused reader costs it nothing.
      const over = await refusedForLimit(pool, read);
      if (over) return limited(read, over.first);
      const { now, server, settings, access } = await reading(guildId, staff);
      const place = await findLoggedMessage(pool, guildId, messageId, now);
      // Audited and counted also when there is nothing: the limit would otherwise tell which ids are there.
      const may = place !== null && (await readable(guildId, server, settings, access, place));
      const outcome = await audited(
        read,
        async (tx) => (may ? loadLoggedMessage(tx, guildId, messageId, now) : null),
        place && !may ? 'channel' : undefined,
      );
      if (!outcome.ok) return outcome;
      // The same answer as for a message that is not there: a refusal tells nothing of it.
      return outcome.result ? { ok: true, message: outcome.result } : NOT_FOUND;
    },

    async list({ guildId, staff, userId, channelId, page }) {
      const denied = await refusal(guildId, staff, READ);
      if (denied) return denied;
      const target: LogRead['target'] = userId
        ? { kind: 'member', id: userId }
        : channelId
          ? { kind: 'channel', id: channelId }
          : { kind: 'server', id: guildId };
      const read: LogRead = { guildId, readerId: readerOf(staff), target };
      const over = await refusedForLimit(pool, read);
      if (over) return limited(read, over.first);
      const { now, server, settings, access } = await reading(guildId, staff);
      const filter: LogFilter = { authorId: userId, channelId };
      const places = await loggedPlaces(pool, guildId, filter, now);
      const open = places.filter(
        ({ channelId: at, parentChannelId }) =>
          !isSkipped(server, settings, at, parentChannelId) && access.may(parentChannelId ?? at),
      );
      let threads = open.filter(({ parentChannelId }) => parentChannelId !== null);
      if (!access.everything) {
        const newest = [...threads].sort((a, b) => (BigInt(a.channelId) < BigInt(b.channelId) ? 1 : -1));
        const there = await Promise.all(
          newest.slice(0, MAX_THREAD_CHECKS).map(async (one) => ((await threadThere(guildId, one.channelId)) ? one : null)),
        );
        threads = there.filter((one) => one !== null);
      }
      const channelIds = [...open.filter((one) => one.parentChannelId === null), ...threads].map((one) => one.channelId);
      // A channel asked for by name that the reader may not read is recorded as refused, and answered like an empty one.
      // A thread is judged by its channel, as stored; an id that neither Discord nor the log holds refuses nothing.
      const asked = places.find((one) => one.channelId === channelId)?.parentChannelId ?? channelId;
      const refused =
        asked !== undefined &&
        (places.length > 0 || server.channels.some((one) => one.channelId === asked)) &&
        !access.may(asked);
      const outcome = await audited(
        read,
        (tx) => listLogged(tx, guildId, { ...filter, channelIds }, { page, size: LOG_PAGE_SIZE }, now),
        refused ? 'channel' : undefined,
      );
      return outcome.ok ? { ok: true, ...outcome.result } : outcome;
    },

    async settings({ guildId, staff }) {
      const stored = await configuration.viewSettings({ guildId, moduleId: MODULE, staff });
      if (!stored.ok) return stored;
      const settings = stored.value as unknown as LogSettings;
      const [server, hidden, retentionDays] = await Promise.all([
        serverOf(guildId),
        loadHiddenChannels(pool, guildId),
        loadMessageLogRetentionDays(pool),
      ]);
      const present = new Set(server.channels.map((channel) => channel.channelId));
      const { noticeChannelId } = settings;
      return {
        ok: true,
        revision: stored.revision,
        settings,
        retentionDays,
        messageContent: options.messageContent,
        hidden,
        present,
        noticeSeenByAll: noticeChannelId !== null && everyoneSees(server, guildId, noticeChannelId),
      };
    },

    async configure({ guildId, staff, revision, change }) {
      const stored = await configuration.viewSettings({ guildId, moduleId: MODULE, staff });
      if (!stored.ok) return stored;
      const before = stored.value as unknown as LogSettings;
      const after = { ...before, ...change };
      if (change.ignoredChannelIds) {
        const chosen = change.ignoredChannelIds;
        const unchosen = before.ignoredChannelIds.filter((id) => !chosen.includes(id));
        if (unchosen.length > 0) {
          // A menu may not offer a channel hidden from the bot or from who saves: unchosen there is not taken off.
          const [hidden, server] = await Promise.all([loadHiddenChannels(pool, guildId), serverOf(guildId)]);
          const access = accessFor(guildId, server, staff);
          const there = new Set(server.channels.map((channel) => channel.channelId));
          const kept = unchosen.filter((id) => hidden.includes(id) || (there.has(id) && !access.may(id)));
          after.ignoredChannelIds = [...chosen, ...kept];
        }
      }
      if (change.noticeChannelId) {
        const server = await serverOf(guildId);
        // Never a channel of elsewhere.
        if (!server.channels.some(({ channelId }) => channelId === change.noticeChannelId)) {
          return fail('errors.invalid_input');
        }
      }
      // Moved only when something becomes recorded, so that any other save keeps what is still queued.
      const widened =
        (before.privacyPolicyUrl === '' && after.privacyPolicyUrl !== '') ||
        before.ignoredChannelIds.some((id) => !after.ignoredChannelIds.includes(id)) ||
        (before.noticeChannelId !== null && before.noticeChannelId !== after.noticeChannelId);
      const recordedSince =
        widened || before.recordedSince === undefined ? (await databaseNow(pool)).toISOString() : before.recordedSince;
      const value = { ...after, recordedSince };
      const saved = await configuration.writeSettings({ guildId, moduleId: MODULE, revision, value, staff });
      return saved.ok ? { ok: true } : saved;
    },

    async record(events) {
      notices.add(await writeMessageLog(pool, events));
    },
    dropped: (guildId, count) => notices.lost(guildId, count),
    flushNotices: () => notices.flush(),
    stop: () => notices.stop(),
  };
}
