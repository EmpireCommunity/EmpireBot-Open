import type {
  ConsumedMessage,
  GuardedMessage,
  MessageHandler,
  MessageLocation,
  ModuleManifest,
  RecordedEvent,
} from '@empirecommunity/bot-contracts';
import type { Logger } from '@empirecommunity/bot-core';
import type { z } from 'zod';

import { MEMBER_MESSAGE_TYPES, messagePayloads } from './message-payloads.js';
import {
  createActionQueue,
  createDropCounter,
  createRecordQueue,
  createShares,
  DROP_REPORT_MS,
  MESSAGE_LIMITS,
} from './message-queues.js';
import type { InstalledModule } from './registry.js';

/**
 * The path of a message event (docs/contracts/messages.md). Intake drops what nobody may read, then the stages run:
 * the guard, the record and the consumers. What is recorded is queued before anything waits for the guard, and every
 * event of a server goes on in the order it arrived, so a delete never overtakes its create.
 */

/** Module switches are read again after this long. */
export const SWITCH_CACHE_MS = 30_000;
/** A read that has not ended by then failed: without a limit its server would wait on it for good. */
export const SWITCH_TIMEOUT_MS = 15_000;

/** Where a channel sits, or null when the bot does not know it, or the parent of a thread. */
export type ChannelPlace = Pick<MessageLocation, 'threadParentId' | 'categoryId'> & { readonly privateThread: boolean };

export interface MessagePipelineDependencies {
  readonly modules: readonly InstalledModule[];
  isModuleEnabled(query: { readonly guildId: string; readonly moduleId: string }): Promise<boolean>;
  isAllowedGuild(guildId: string): boolean;
  channelPlace(channelId: string): ChannelPlace | null;
  /** Whether the bot asked Discord for message content. */
  readonly messageContent: boolean;
  readonly logger: Logger;
}

export interface MessagePipeline {
  /** One gateway dispatch, as received; other events are ignored. */
  dispatch(type: string, data: unknown): void;
  /** Resolves when nothing is queued or running. */
  idle(): Promise<void>;
  /** Takes nothing more, and finishes what is queued. */
  stop(): Promise<void>;
}

type Stage<S extends MessageHandler['stage']> = Extract<MessageHandler, { stage: S }> & {
  readonly moduleId: string;
  /** The host asked Discord for message content, and the module's own manifest declares that it reads it. */
  readonly readsContent: boolean;
};

// Run at boot: a mistake stops the process.
function stagesOf(modules: readonly InstalledModule[], messageContent: boolean) {
  const handlers = modules.flatMap(({ manifest, bot }) => {
    if (!bot?.messages) return [];
    checkIntent(manifest);
    const readsContent = messageContent && (manifest.intents?.includes('MessageContent') ?? false);
    return [{ ...bot.messages, moduleId: manifest.id, readsContent }];
  });
  const of = <S extends MessageHandler['stage']>(stage: S) =>
    handlers.filter((handler): handler is Stage<S> => handler.stage === stage);
  const guards = of('guard');
  const records = of('record');
  if (guards.length > 1 || records.length > 1) throw new Error('only one module may guard, and one record, messages');
  const moduleIds = handlers.map(({ moduleId }) => moduleId);
  return { guard: guards[0], record: records[0], consumers: of('consume'), moduleIds };
}

function checkIntent({ id, intents }: ModuleManifest): void {
  if (!intents?.includes('GuildMessages')) throw new Error(`module ${id} handles messages without GuildMessages`);
}

type Modules = ReadonlySet<string>;

interface Switches {
  readonly readAt: number;
  /** Unset until the read ends, and after one that failed. */
  on?: Modules;
  error?: unknown;
  read: Promise<void>;
}

export function createMessagePipeline(deps: MessagePipelineDependencies): MessagePipeline {
  const { guard, record, consumers, moduleIds } = stagesOf(deps.modules, deps.messageContent);
  const drops = createDropCounter(deps.logger, (guildId, count) => record?.dropped?.(guildId, count));
  const waiting = createShares(MESSAGE_LIMITS.waiting);
  const handling = createShares(MESSAGE_LIMITS.handling);
  const consuming = createShares(MESSAGE_LIMITS.consuming);
  const actions = createActionQueue(drops, (guildId, { rule, messages }) =>
    recorded({ kind: 'removed', guildId, rule, messageIds: messages.map(({ messageId }) => messageId) }),
  );
  const records = createRecordQueue(async (events) => record?.record(events), drops);
  const running = new Set<Promise<void>>();
  let stopped = false;
  const report = setInterval(() => drops.report(), DROP_REPORT_MS).unref();

  const track = (work: Promise<void>) => {
    running.add(work);
    void work.finally(() => running.delete(work));
  };

  // Which modules with a message handler are on, per server. A failed read is not kept: the next event reads again.
  const switches = new Map<string, Switches>();

  const readSwitches = (guildId: string): Switches => {
    const entry: Switches = { readAt: Date.now(), read: Promise.resolve() };
    switches.set(guildId, entry);
    const read = async (moduleId: string) =>
      (await deps.isModuleEnabled({ guildId, moduleId })) ? [moduleId] : [];
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the module switches were not read in time')), SWITCH_TIMEOUT_MS).unref();
    });
    entry.read = Promise.race([Promise.all(moduleIds.map(read)), late])
      .then(
        (on) => {
          entry.on = new Set(on.flat());
        },
        (error: unknown) => {
          entry.error = error;
          switches.delete(guildId);
        },
      )
      .finally(() => clearTimeout(timer));
    return entry;
  };

  // At once while the cache holds; else the events of the server wait, and go on in the order they arrived.
  const withSwitches = (guildId: string, go: (on: Modules) => void) => {
    let entry = switches.get(guildId);
    if (!entry || (entry.on && Date.now() - entry.readAt >= SWITCH_CACHE_MS)) entry = readSwitches(guildId);
    // Not past what still waits: the switches can be set a moment before the waiting events run.
    if (entry.on && !waiting.held(guildId)) return go(entry.on);
    if (!waiting.take(guildId)) return drops.add(guildId, 'waiting');
    const { read } = entry;
    track(
      read.then(() => {
        waiting.release(guildId);
        if (entry.on) go(entry.on);
        else drops.add(guildId, 'switches_failed', entry.error);
      }),
    );
  };

  const runConsumers = async (message: ConsumedMessage, on: Modules) => {
    for (const consumer of consumers) {
      if (!on.has(consumer.moduleId)) continue;
      try {
        await consumer.consume({ ...message });
      } catch (error) {
        drops.add(message.guildId, 'consume_failed', error);
      }
    }
  };

  // Places of their own: a slow consumer never keeps a message from the guard.
  const consume = (message: ConsumedMessage, on: Modules) => {
    const { guildId } = message;
    if (!consumers.some(({ moduleId }) => on.has(moduleId))) return;
    if (!consuming.take(guildId)) return drops.add(guildId, 'consume');
    track(runConsumers(message, on).finally(() => consuming.release(guildId)));
  };

  // Async, so that a guard that throws at once fails like one whose promise is rejected.
  const runGuard = async (stage: Stage<'guard'>, message: GuardedMessage, on: Modules) => {
    const { content, ...consumed }: GuardedMessage = message;
    const action = await stage.check({ ...consumed, content });
    if (action) actions.push(message.guildId, action);
    else consume(consumed, on);
  };

  // The guard's place is held until it has decided. A guard that fails leaves the message unconsumed.
  const check = (stage: Stage<'guard'>, message: GuardedMessage, on: Modules) => {
    const { guildId } = message;
    if (!handling.take(guildId)) return drops.add(guildId, 'handling');
    track(
      runGuard(stage, message, on)
        .catch((error: unknown) => drops.add(guildId, 'check_failed', error))
        .finally(() => handling.release(guildId)),
    );
  };

  const created = (data: z.output<typeof messagePayloads.create>, place: ChannelPlace | null, on: Modules) => {
    const { guild_id: guildId, channel_id: channelId } = data;
    if (!place) return drops.add(guildId, 'unknown_channel');
    const { threadParentId, categoryId, privateThread } = place;
    const message = {
      guildId,
      messageId: data.id,
      channelId,
      threadParentId,
      categoryId,
      authorId: data.author.id,
      postedAt: data.timestamp,
    };
    // The text of a forward is another person's.
    const content = data.forwarded ? '' : data.content;
    // Queued before the guard is asked anything: its delete cannot come first.
    if (record?.readsContent && on.has(record.moduleId) && !privateThread) {
      records.push({
        ...message,
        kind: 'created',
        content,
        attachments: data.attachments.length,
        stickers: data.sticker_items?.length ?? 0,
        forwarded: data.forwarded,
      });
    }
    const seen = { ...message, authorRoleIds: data.member?.roles ?? null };
    if (!(guard && on.has(guard.moduleId))) return consume(seen, on);
    check(guard, { ...seen, content: guard.readsContent ? content : null }, on);
  };

  const recorded = (event: RecordedEvent) =>
    withSwitches(event.guildId, (on) => {
      if (record && on.has(record.moduleId)) records.push(event);
    });

  // A payload that does not read is counted, never logged: it may hold the text of a message.
  const read = <S extends z.ZodType>(schema: S, guildId: string, data: unknown): z.output<S> | null => {
    const parsed = schema.safeParse(data);
    if (parsed.success) return parsed.data;
    drops.add(guildId, 'unreadable');
    return null;
  };

  const handlers: Readonly<Record<string, (guildId: string, data: unknown) => void>> = {
    MESSAGE_CREATE(guildId, raw) {
      const data = read(messagePayloads.create, guildId, raw);
      // The bot's own messages are a bot's.
      if (!data || data.author.bot || data.webhook_id || !MEMBER_MESSAGE_TYPES.has(data.type)) return;
      // Placed as it arrives: the channel may be gone by the time the switches are read.
      const place = deps.channelPlace(data.channel_id);
      withSwitches(guildId, (on) => {
        if (on.size > 0) created(data, place, on);
      });
    },
    MESSAGE_UPDATE(guildId, raw) {
      const data = read(messagePayloads.update, guildId, raw);
      if (!data || !record?.readsContent || data.author?.bot || data.webhook_id) return;
      if (data.type !== undefined && !MEMBER_MESSAGE_TYPES.has(data.type)) return;
      const { content, edited_timestamp: editedAt } = data;
      // Without an edit time Discord only added an embed or the like.
      if (content === undefined || !editedAt) return;
      const place = deps.channelPlace(data.channel_id);
      if (place?.privateThread) return;
      withSwitches(guildId, (on) => {
        if (!on.has(record.moduleId)) return;
        // It may be a private thread: its text goes nowhere.
        if (!place) return drops.add(guildId, 'unknown_channel');
        records.push({ kind: 'edited', guildId, channelId: data.channel_id, messageId: data.id, content, editedAt });
      });
    },
    MESSAGE_DELETE(guildId, raw) {
      const data = read(messagePayloads.delete, guildId, raw);
      if (!data) return;
      recorded({ kind: 'deleted', guildId, channelId: data.channel_id, messageIds: [data.id], bulk: false });
    },
    MESSAGE_DELETE_BULK(guildId, raw) {
      const data = read(messagePayloads.deleteBulk, guildId, raw);
      if (!data) return;
      recorded({ kind: 'deleted', guildId, channelId: data.channel_id, messageIds: data.ids, bulk: true });
    },
  };

  const idle = async () => {
    while (running.size > 0 || records.pending() || actions.running().length > 0) {
      await Promise.all([...running, ...actions.running(), records.flush()]);
    }
  };

  return {
    dispatch(type, data) {
      if (stopped || moduleIds.length === 0 || !Object.hasOwn(handlers, type)) return;
      const scope = messagePayloads.scope.safeParse(data);
      if (!scope.success || !deps.isAllowedGuild(scope.data.guild_id)) return;
      handlers[type]?.(scope.data.guild_id, data);
    },
    idle,
    async stop() {
      stopped = true;
      clearInterval(report);
      await idle();
      drops.report();
    },
  };
}
