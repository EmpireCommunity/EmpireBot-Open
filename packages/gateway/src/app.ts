import { setTimeout as sleep } from 'node:timers/promises';

import type { MessageParams, MessageSpec, MirrorStore, ModerationPort, RolePort } from '@empirecommunity/bot-contracts';
import {
  type AlertSender,
  type AlertService,
  ConfigError,
  coreManifest,
  errorSummary,
  type Logger,
  type Secret,
} from '@empirecommunity/bot-core';
import type { Translator } from '@empirecommunity/bot-i18n';
import {
  ChannelType,
  Client,
  type ClientOptions,
  Events,
  GatewayIntentBits,
  GatewayOpcodes,
  MessageFlags,
  Options,
  RESTEvents,
  Routes,
  Status,
} from 'discord.js';

import { alertMessages, sendAlert as postAlert } from './alert-sender.js';
import { coreBotPart, type CoreServices } from './core-commands.js';
import { intentsOf } from './intents.js';
import { createMemberEvents } from './member-events.js';
import { type ChannelPlace, createMessagePipeline } from './message-pipeline.js';
import { createMirror } from './mirror.js';
import { type AutomodPort, createAutomodPort } from './automod-port.js';
import { createModerationPort, guildViewOf } from './moderation-port.js';
import { pause } from './pause.js';
import type { GatewayPorts } from './ports.js';
import { createRegistry, type InstalledModule } from './registry.js';
import { createRenderer, cutEscaped, escapeParams, MAX_CONTENT } from './render.js';
import { NO_MENTIONS } from './responder.js';
import { createRolePort, until } from './role-port.js';
import { type DeliveredChannel, deliveredChannelOf } from './roles.js';
import { createRouter } from './router.js';

/** The gateway connection of the bot process: login, health, the allow list and what ends the process. */

export interface BotAppOptions {
  /** The installed modules; the core is added here. */
  readonly modules: readonly InstalledModule[];
  readonly translator: Translator;
  readonly ports: GatewayPorts;
  /** What the core's commands call. */
  readonly services: CoreServices;
  /** Asked to post what waits while connected, and told what the mirror removed. */
  readonly alerts: Pick<AlertService, 'deliver' | 'lost'>;
  readonly logger: Logger;
  readonly token: Secret;
  /** Empty means every server. */
  readonly allowedGuildIds: readonly string[];
  /** The host asked for the privileged intent MessageContent. Off unless it says so. */
  readonly messageContent?: boolean;
  /** Where the mirror of the servers is written. */
  readonly mirror: MirrorStore;
  /** Replaced by tests, which never reach Discord. */
  readonly createClient?: (options: ClientOptions) => Client;
}

export interface BotApp {
  /** Logs in, retrying what time can fix, until connected or stopped. */
  start(): Promise<void>;
  isConnected(): boolean;
  /** The bot's own user id, undefined until Discord said it. */
  botUserId(): string | undefined;
  /** What the moderation service asks of Discord; it fails while the bot is not connected. */
  readonly moderation: ModerationPort;
  /** What automod asks of Discord; it fails while the bot is not connected. */
  readonly automod: AutomodPort;
  /** The language a server reads in. */
  serverLocale(guildId: string): Promise<string>;
  /** The role changes and channel reads; they fail while the bot is not connected. */
  readonly roles: RolePort;
  /**
   * Posts a message of a module in a channel, in the language of the server, and answers with its id. Rejects when
   * Discord refuses or the signal ends.
   */
  postMessage(
    guildId: string,
    channelId: string,
    moduleId: string,
    spec: MessageSpec,
    signal: AbortSignal,
  ): Promise<string>;
  /** Deletes a message the bot posted. */
  deleteMessage(guildId: string, channelId: string, messageId: string, signal: AbortSignal): Promise<void>;
  /**
   * Posts a text that staff wrote, cut at what Discord takes, in the language of the server. Only the members listed can
   * be pinged, whatever the text says.
   */
  postText(
    guildId: string,
    channelId: string,
    compose: (say: (key: string, params?: MessageParams) => string) => string,
    pingedUserIds: readonly string[],
    signal: AbortSignal,
  ): Promise<void>;
  /** Posts one alert. Rejects for a server the bot is not in, or does not serve. */
  readonly sendAlert: AlertSender['send'];
  /**
   * Rejects when the process must end: with a ConfigError when only a change by the operator can help, and with an
   * ordinary error when it should be started again, clean. After stop() the caller exits the process.
   */
  readonly fatal: Promise<never>;
  stop(): Promise<void>;
}

const FIRST_RETRY_MS = 5000;
const MAX_RETRY_MS = 5 * 60_000;
const DRAIN_MS = 5000;
/** Channels of payloads kept until the library emits their interaction; far more than can be on the way. */
const MAX_DELIVERED = 1000;
/** The contract asks for one at least every 20 s. */
export const HEARTBEAT_MS = 15_000;
/** How often the change notices are read. */
export const ALERT_POLL_MS = 15_000;
/** A shard in one of these has a connection: Discord sends the servers before the library calls it ready. */
const SENDING: ReadonlySet<Status> = new Set([Status.Ready, Status.WaitingForGuilds]);

const BAD_TOKEN = { key: 'DISCORD_BOT_TOKEN', reason: 'Discord refused it' };
const BAD_INTENTS = {
  key: 'gateway intents',
  reason: 'refused: turn on the Server Members Intent, and any other privileged one a module needs, in the portal',
};
const BAD_SHARDING = { key: 'gateway shards', reason: 'Discord refused the shard settings' };

// The close codes after which discord.js does not reconnect.
const FATAL_CLOSE = new Map([
  [4004, BAD_TOKEN],
  [4010, BAD_SHARDING],
  [4011, BAD_SHARDING],
  [4012, BAD_SHARDING],
  [4013, BAD_INTENTS],
  [4014, BAD_INTENTS],
]);

export function createBotApp(options: BotAppOptions): BotApp {
  const { logger, translator, allowedGuildIds } = options;
  const modules = [{ manifest: coreManifest, bot: coreBotPart(options.services) }, ...options.modules];
  const intents = intentsOf(
    modules.map(({ manifest }) => manifest),
    options.messageContent,
  );
  // A message manager that keeps nothing: the pipeline reads the events as they come, and no second copy of a text stays.
  const makeCache = Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 });
  const allowed = new Set(allowedGuildIds);
  const isAllowedGuild = (guildId: string) => allowed.size === 0 || allowed.has(guildId);
  const createClient = options.createClient ?? ((clientOptions) => new Client(clientOptions));

  let client: Client | null = null;
  let stopping = false;
  const stopWaiting = new AbortController();
  const leaving = new Set<string>();
  let failWith: (error: Error) => void = () => undefined;
  const fatal = new Promise<never>((_, reject) => {
    failWith = reject;
  });
  fatal.catch(() => undefined);
  let isFatal = false;

  const fail = (error: Error) => {
    if (isFatal || stopping) return;
    isFatal = true;
    stopWaiting.abort();
    failWith(error);
  };

  const refuse = (problem: { key: string; reason: string }) => fail(new ConfigError('bot', [problem]));

  const leaveGuild = async (guildId: string) => {
    if (!client || leaving.has(guildId)) return;
    leaving.add(guildId);
    try {
      await client.rest.delete(Routes.userGuild(guildId));
      logger.info('guild.left', { guildId });
    } catch (error) {
      // It keeps refusing every interaction of this server.
      logger.error('guild.leave_failed', { guildId, ...errorSummary(error) });
    } finally {
      leaving.delete(guildId);
    }
  };

  const registry = createRegistry(modules, translator);
  const members = createMemberEvents(modules, (query) => options.ports.isModuleEnabled(query), logger);

  const router = createRouter({
    registry,
    translator,
    ports: options.ports,
    logger,
    isAllowedGuild,
    leaveGuild,
  });

  const mirror = createMirror({
    arrived: members.arrived,
    left: members.left,
    roleChanged: members.roleChanged,
    store: options.mirror,
    logger,
    isAllowedGuild,
    signal: stopWaiting.signal,
    lost: (guildId, commands) => options.alerts.lost(guildId, commands),
    requestMembers(shardId, guildId, nonce) {
      const shard = client?.ws.shards.get(shardId);
      // The library drops the promise of a send: without a connection it would end the process.
      if (!shard || !SENDING.has(shard.status)) throw new Error('no shard to ask');
      // docs.discord.com/developers/events/gateway-events#request-guild-members: an empty query and no limit is all.
      shard.send({ op: GatewayOpcodes.RequestGuildMembers, d: { guild_id: guildId, query: '', limit: 0, nonce } });
    },
  });
  // The library's cache of channels and threads: a message does not say where its channel sits.
  const channelPlace = (channelId: string): ChannelPlace | null => {
    const channel = client?.channels.cache.get(channelId);
    if (!channel || channel.isDMBased()) return null;
    if (!channel.isThread()) return { threadParentId: null, categoryId: channel.parentId, privateThread: false };
    const { parent } = channel;
    if (!parent) return null;
    const privateThread = channel.type === ChannelType.PrivateThread;
    return { threadParentId: parent.id, categoryId: parent.parentId, privateThread };
  };
  const messages = createMessagePipeline({
    modules,
    isModuleEnabled: (query) => options.ports.isModuleEnabled(query),
    isAllowedGuild,
    channelPlace,
    // What was asked of Discord, not the key alone: without the intent the text arrives empty.
    messageContent: intents.includes(GatewayIntentBits.MessageContent),
    logger,
  });

  let heartbeat: NodeJS.Timeout | undefined;
  let alertPoll: NodeJS.Timeout | undefined;
  let delivering: Promise<void> = Promise.resolve();
  const directChannels = new Map<string, string>();

  const sendAlert: AlertSender['send'] = async (guildId, to, lines, signal) => {
    const guild = client?.guilds.cache.get(guildId);
    if (!client || !guild || !isAllowedGuild(guildId)) throw new Error('the bot is not in that server');
    // A channel reads the language of the server; the owner, by direct message, their own.
    const userId = 'ownerId' in to ? to.ownerId : '0';
    const query = { guildId, userId, userLocale: '', guildLocale: guild.preferredLocale };
    const locales = await options.ports.resolveLocale(query);
    const locale = 'ownerId' in to ? locales.member : locales.guild;
    // An owner of several servers has to know which one a direct message is about.
    const about = 'ownerId' in to ? [{ key: 'core.alerts.server', params: { server: guildId } }, ...lines] : lines;
    await postAlert(client.rest, to, alertMessages(translator, locale, about), directChannels, signal);
  };

  // Throws while the bot is not connected, or does not serve that server.
  const serving = (guildId: string) => {
    const guild = client?.guilds.cache.get(guildId);
    if (!client || !guild || !isAllowedGuild(guildId)) throw new Error('the bot is not in that server');
    return { rest: client.rest, guild };
  };
  const moderation = createModerationPort({
    translator,
    resolveLocale: (query) => options.ports.resolveLocale(query),
    connection(guildId) {
      const { rest, guild } = serving(guildId);
      return { rest, guild: guildViewOf(guild) };
    },
  });
  const roles = createRolePort((guildId) => serving(guildId).rest);

  const automod = createAutomodPort(serving);
  const serverLocale = async (guildId: string) => {
    const { guild } = serving(guildId);
    const query = { guildId, userId: '0', userLocale: '', guildLocale: guild.preferredLocale };
    return (await options.ports.resolveLocale(query)).guild;
  };

  const postMessage: BotApp['postMessage'] = async (guildId, channelId, moduleId, spec, signal) => {
    const { rest, guild } = serving(guildId);
    const query = { guildId, userId: '0', userLocale: '', guildLocale: guild.preferredLocale };
    const { guild: locale } = await options.ports.resolveLocale(query);
    const renderer = createRenderer(translator, moduleId, (action) => registry.component(moduleId, action)?.declaration);
    // No embed of ours, so any link preview is suppressed; nothing can mention.
    const body = {
      ...renderer.message(spec, { locale, gender: null }),
      flags: MessageFlags.SuppressEmbeds,
      allowed_mentions: { parse: [] },
    };
    const posted = await until(signal, rest.post(Routes.channelMessages(channelId), { body, signal }));
    return (posted as { readonly id: string }).id;
  };

  // docs.discord.com/developers/resources/message#delete-message: one's own needs no permission.
  const deleteMessage: BotApp['deleteMessage'] = async (guildId, channelId, messageId, signal) => {
    const { rest } = serving(guildId);
    await until(signal, rest.delete(Routes.channelMessage(channelId, messageId), { signal }));
  };

  const postText: BotApp['postText'] = async (guildId, channelId, compose, pingedUserIds, signal) => {
    const { rest, guild } = serving(guildId);
    const query = { guildId, userId: '0', userLocale: '', guildLocale: guild.preferredLocale };
    const { guild: locale } = await options.ports.resolveLocale(query);
    const body = {
      content: cutEscaped(
        compose((key, params) => translator.translate(locale, key, escapeParams(params))),
        MAX_CONTENT,
      ),
      // A plain address stays a link, without its preview.
      flags: MessageFlags.SuppressEmbeds,
      // Discord refuses a message that lists an id twice.
      allowed_mentions: { parse: [], users: [...new Set(pingedUserIds)] },
    };
    await until(signal, rest.post(Routes.channelMessages(channelId), { body, signal }));
  };

  const enforceAllowList = async (guildIds: Iterable<string>) => {
    for (const guildId of guildIds) {
      if (!isAllowedGuild(guildId)) await leaveGuild(guildId);
    }
  };

  // The raw packet comes before the event the library builds from it, and both name the interaction.
  const delivered = new Map<string, DeliveredChannel>();
  const keepChannel = (data: unknown) => {
    const found = deliveredChannelOf(data);
    if (!found) return;
    delivered.set(found.id, found.channel);
    const [oldest] = delivered.keys();
    if (delivered.size > MAX_DELIVERED && oldest !== undefined) delivered.delete(oldest);
  };

  const wire = (next: Client) => {
    next.on(Events.InteractionCreate, (interaction) => {
      const channel = delivered.get(interaction.id);
      delivered.delete(interaction.id);
      void router.handle(interaction, channel);
    });
    next.on(Events.GuildCreate, (guild) => void enforceAllowList([guild.id]));
    // READY opens a new session; a resume does not send it. The library's "shard ready" comes only after the servers.
    next.on(Events.Raw, (packet: { t?: string; d?: unknown }, shardId: number) => {
      if (stopping || !packet.t) return;
      if (packet.t === 'INTERACTION_CREATE') return keepChannel(packet.d);
      mirror.dispatch(packet.t, packet.d, shardId);
      messages.dispatch(packet.t, packet.d);
    });
    next.on(Events.ShardReady, (shardId) => {
      logger.info('gateway.ready', { shardId });
      void enforceAllowList([...next.guilds.cache.keys()]);
    });
    next.on(Events.ShardResume, (shardId) => logger.info('gateway.resumed', { shardId }));
    next.on(Events.ShardReconnecting, (shardId) => logger.warn('gateway.reconnecting', { shardId }));
    next.on(Events.ShardDisconnect, ({ code }, shardId) => {
      logger.fatal('gateway.closed', { shardId, code });
      const problem = FATAL_CLOSE.get(code);
      if (problem) refuse(problem);
    });
    next.on(Events.ShardError, (error, shardId) => logger.warn('gateway.error', { shardId, ...errorSummary(error) }));
    next.on(Events.Error, (error) => logger.error('client.error', errorSummary(error)));
    // A 401 on a request that carried the bot token. Interaction callbacks carry none.
    next.rest.on(RESTEvents.Response, (request, response) => {
      if (response.status === 401 && request.data.auth !== false) refuse(BAD_TOKEN);
    });
  };

  // Each attempt takes a new client: one that failed to log in has been destroyed.
  const attempt = async () => {
    client = createClient({ intents, makeCache, allowedMentions: { ...NO_MENTIONS, parse: [] } });
    wire(client);
    await client.login(options.token.reveal());
  };

  // Once the shards exist, the library keeps a failed first connection trying by itself, even from a destroyed client
  // (discord.js 14.28.1, @discordjs/ws 1.2.3). Another attempt here would add a second one, which would later identify
  // and handle every interaction twice. Only the end of the process stops it.
  const abandon = (error: unknown) => {
    client?.removeAllListeners(Events.InteractionCreate);
    const { code } = errorSummary(error);
    logger.error('gateway.connect_failed', errorSummary(error));
    fail(Object.assign(new Error('the gateway connection failed'), { code }));
  };

  const isConnected = () => {
    if (stopping || !client || client.ws.shards.size === 0) return false;
    // The status of the manager stays "ready" while a shard reconnects: each shard is asked.
    return client.ws.shards.every((shard) => shard.status === Status.Ready);
  };

  return {
    fatal,
    moderation,
    automod,
    serverLocale,
    roles,
    sendAlert,
    postMessage,
    deleteMessage,
    postText,
    async start() {
      logger.info('guild.allow_list', { mode: allowed.size === 0 ? 'open' : 'list', allowed: allowed.size });
      await mirror.markAllStale();
      heartbeat = setInterval(() => {
        if (isConnected()) void mirror.heartbeat();
      }, HEARTBEAT_MS).unref();
      alertPoll = setInterval(() => {
        if (isConnected()) delivering = options.alerts.deliver();
      }, ALERT_POLL_MS).unref();
      for (let wait = FIRST_RETRY_MS; !stopping && !isFatal; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
        try {
          await attempt();
          return;
        } catch (error) {
          const { code } = errorSummary(error);
          if (code === 'TokenInvalid') return refuse(BAD_TOKEN);
          if (stopping || isFatal) return;
          if (client && client.ws.shards.size > 0) return abandon(error);
          logger.warn('gateway.login_failed', { ...errorSummary(error), retrySeconds: wait / 1000 });
          await pause(wait, stopWaiting.signal);
        }
      }
    },
    isConnected,
    botUserId: () => client?.user?.id,
    async stop() {
      stopping = true;
      stopWaiting.abort();
      clearInterval(heartbeat);
      clearInterval(alertPoll);
      client?.removeAllListeners(Events.InteractionCreate);
      const drained = Promise.all([router.idle(), mirror.stop().then(members.stop), messages.stop(), delivering]);
      await Promise.race([drained, sleep(DRAIN_MS, undefined, { ref: false })]);
      await client?.destroy();
    },
  };
}
