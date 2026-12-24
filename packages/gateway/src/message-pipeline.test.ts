import {
  type BotPart,
  type ConsumedMessage,
  type GuardedMessage,
  type IntentName,
  type MessageHandler,
  NO_MEMBER_DATA,
  type RecordedEvent,
} from '@empirecommunity/bot-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ChannelPlace, createMessagePipeline, SWITCH_CACHE_MS, SWITCH_TIMEOUT_MS } from './message-pipeline.js';
import { createShares, DROP_REPORT_MS, MESSAGE_LIMITS, RECORD_BATCH, RECORD_DELAY_MS } from './message-queues.js';
import type { InstalledModule } from './registry.js';
import { recordingLogger } from './testkit/discord.testkit.js';

const GUILD = '100000000000000001';
const OTHER_GUILD = '100000000000000002';
const OFF_GUILD = '100000000000000003';
const STRANGER = '100000000000000009';
const CHANNEL = '500000000000000001';
const PRIVATE_THREAD = '500000000000000002';
const UNKNOWN = '500000000000000003';
const AUTHOR = '200000000000000001';
const MARKED = 'zebra-marked-text';

const IDS = ['guildId', 'messageId', 'channelId', 'threadParentId', 'categoryId'];

const author = { id: AUTHOR };

const create = (id: number, fields: Record<string, unknown> = {}) => ({
  guild_id: GUILD,
  channel_id: CHANNEL,
  id: String(id),
  type: 0,
  author,
  content: MARKED,
  timestamp: '2026-01-01T00:00:00.000000+00:00',
  attachments: [{}, {}],
  sticker_items: [{}],
  member: { roles: ['300000000000000001'] },
  ...fields,
});

const removal = (id: number, guildId = GUILD) => ({ guild_id: guildId, channel_id: CHANNEL, id: String(id) });

const PLACES: Record<string, ChannelPlace> = {
  [CHANNEL]: { threadParentId: null, categoryId: '600000000000000001', privateThread: false },
  [PRIVATE_THREAD]: { threadParentId: CHANNEL, categoryId: null, privateThread: true },
};

const moduleOf = (
  id: string,
  messages: MessageHandler,
  intents: readonly IntentName[] = ['GuildMessages', 'MessageContent'],
): InstalledModule => ({
  manifest: { id, intents, data: NO_MEMBER_DATA },
  bot: { moduleId: id, messages } as BotPart,
});

function setup(
  options: {
    messageContent?: boolean;
    check?: (message: GuardedMessage) => ReturnType<Extract<MessageHandler, { stage: 'guard' }>['check']>;
    record?: (events: readonly RecordedEvent[]) => Promise<void>;
    lost?: (guildId: string, count: number) => void;
    consume?: (message: ConsumedMessage) => Promise<void>;
    enabled?: (query: { guildId: string; moduleId: string }) => Promise<boolean>;
    places?: Record<string, ChannelPlace>;
    intents?: readonly IntentName[];
  } = {},
) {
  const guarded: GuardedMessage[] = [];
  const events: RecordedEvent[] = [];
  const consumed: ConsumedMessage[] = [];
  const check = vi.fn(async (message: GuardedMessage) => {
    guarded.push(message);
    return options.check ? options.check(message) : null;
  });
  const record = vi.fn(async (batch: readonly RecordedEvent[]) => {
    events.push(...batch);
    await options.record?.(batch);
  });
  const consume = vi.fn(async (message: ConsumedMessage) => {
    consumed.push(message);
    await options.consume?.(message);
  });
  const enabled = vi.fn(options.enabled ?? (async ({ guildId }: { guildId: string }) => guildId !== OFF_GUILD));
  const { logger, entries } = recordingLogger();
  const pipeline = createMessagePipeline({
    modules: [
      moduleOf('automod', { stage: 'guard', check }, options.intents),
      moduleOf(
        'message-log',
        { stage: 'record', record, ...(options.lost && { dropped: options.lost }) },
        options.intents,
      ),
      moduleOf('xp', { stage: 'consume', consume }),
    ],
    isModuleEnabled: enabled,
    isAllowedGuild: (guildId) => guildId !== STRANGER,
    channelPlace: (channelId) => (options.places ?? PLACES)[channelId] ?? null,
    messageContent: options.messageContent ?? true,
    logger,
  });
  const send = (data: unknown, type = 'MESSAGE_CREATE') => pipeline.dispatch(type, data);
  const dropped = () => {
    vi.advanceTimersByTime(DROP_REPORT_MS);
    return entries.filter(({ event }) => event === 'messages.dropped').map(({ fields }) => fields);
  };
  return { pipeline, send, dropped, guarded, events, consumed, check, record, consume, enabled, entries };
}

/** Lets what only waits on promises run; the clock does not move. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('message intake', () => {
  it.each([
    ['a direct message', { guild_id: undefined }],
    ['a server not allowed', { guild_id: STRANGER }],
    ['a server with every module off', { guild_id: OFF_GUILD }],
    ['a system message', { type: 7 }],
    ['a bot, the bot itself included', { author: { id: AUTHOR, bot: true } }],
    ['a webhook', { webhook_id: '700000000000000001' }],
    ['a channel it does not know', { channel_id: UNKNOWN }],
    ['a payload it cannot read', { author: undefined }],
  ])('gives %s to no handler', async (_, fields) => {
    const test = setup();

    test.send(create(1, fields));
    await test.pipeline.idle();

    expect([test.check.mock.calls, test.record.mock.calls, test.consume.mock.calls]).toEqual([[], [], []]);
  });

  it.each([
    ['of a bot', { author: { id: AUTHOR, bot: true } }],
    ['of a webhook', { webhook_id: '700000000000000001' }],
    ['of a system message', { type: 7 }],
    ['without an edit time', { edited_timestamp: null }],
    ['without its text', { content: undefined }],
    ['in a channel it does not know, which may be a private thread', { channel_id: UNKNOWN }],
  ])('records no edit %s', async (_, fields) => {
    const test = setup();
    const edit = { ...removal(1), content: MARKED, edited_timestamp: '2026-01-01T00:00:01+00:00', ...fields };

    test.send(edit, 'MESSAGE_UPDATE');
    await test.pipeline.idle();

    expect(test.record).not.toHaveBeenCalled();
  });

  it('keeps a private thread from the record, and still guards it', async () => {
    const test = setup();

    const edit = { content: MARKED, edited_timestamp: '2026-01-01T00:00:01+00:00' };

    test.send(create(1, { channel_id: PRIVATE_THREAD }));
    test.send({ ...removal(1), channel_id: PRIVATE_THREAD, ...edit }, 'MESSAGE_UPDATE');
    await test.pipeline.idle();

    expect(test.check).toHaveBeenCalledTimes(1);
    expect(test.record).not.toHaveBeenCalled();
  });

  it('runs a module only where it is on, and reads the switches again after the cache', async () => {
    let on = false;
    const test = setup({ enabled: async ({ moduleId }) => moduleId === 'xp' || (moduleId === 'message-log' && on) });

    test.send(create(1));
    await test.pipeline.idle();
    on = true;
    test.send(create(2));
    await test.pipeline.idle();
    vi.advanceTimersByTime(SWITCH_CACHE_MS);
    test.send(create(3));
    await test.pipeline.idle();

    expect(test.check).not.toHaveBeenCalled();
    expect(test.consumed).toHaveLength(3);
    expect(test.events).toMatchObject([{ kind: 'created', messageId: '3' }]);
  });

  it('places a message as it arrives, though its channel is gone once the switches are read', async () => {
    const places = { ...PLACES };
    const test = setup({ places });

    test.send(create(1));
    Reflect.deleteProperty(places, CHANNEL);
    await test.pipeline.idle();

    expect(test.events).toMatchObject([{ messageId: '1' }]);
  });

  it('gives up a read of the switches that does not end, and reads again', async () => {
    let hangs = true;
    const test = setup({ enabled: () => (hangs ? new Promise(() => undefined) : Promise.resolve(true)) });

    test.send(create(1));
    await vi.advanceTimersByTimeAsync(SWITCH_TIMEOUT_MS);
    hangs = false;
    test.send(create(2));
    await test.pipeline.idle();

    expect(test.events).toMatchObject([{ messageId: '2' }]);
    expect(test.dropped()).toMatchObject([{ kind: 'switches_failed', count: 1 }]);
  });

  it('counts what it could not read the switches for, and reads again', async () => {
    let broken = true;
    const test = setup({
      enabled: async () => {
        if (broken) throw Object.assign(new Error(MARKED), { code: '57P01' });
        return true;
      },
    });

    test.send(create(1));
    await test.pipeline.idle();
    broken = false;
    test.send(create(2));
    await test.pipeline.idle();

    expect(test.events).toMatchObject([{ messageId: '2' }]);
    expect(test.dropped()).toEqual([
      { guildId: GUILD, kind: 'switches_failed', count: 1, type: 'Error', code: '57P01' },
    ]);
  });
});

describe('message stages', () => {
  it('gives each stage only what it may read', async () => {
    const test = setup();

    test.send(create(1));
    await test.pipeline.idle();

    const fields = (value: object) => Object.keys(value).sort();
    const person = [...IDS, 'authorId', 'authorRoleIds', 'postedAt'].sort();
    expect(fields(test.consumed[0] as object)).toEqual(person);
    expect(fields(test.guarded[0] as object)).toEqual([...person, 'content'].sort());
    expect(test.events[0]).toEqual({
      kind: 'created',
      guildId: GUILD,
      messageId: '1',
      channelId: CHANNEL,
      threadParentId: null,
      categoryId: '600000000000000001',
      authorId: AUTHOR,
      postedAt: Date.parse('2026-01-01T00:00:00Z'),
      content: MARKED,
      attachments: 2,
      stickers: 1,
      forwarded: false,
    });
  });

  it('runs the action of the guard, records the message and consumes nothing of it', async () => {
    const action = vi.fn(async () => undefined);
    const test = setup({ check: async () => action });

    test.send(create(1, { message_reference: { type: 1 }, member: undefined }));
    await test.pipeline.idle();

    expect(action).toHaveBeenCalledTimes(1);
    expect(test.consume).not.toHaveBeenCalled();
    expect(test.events).toMatchObject([{ forwarded: true, content: '' }]);
    expect(test.guarded[0]?.content).toBe('');
    expect(test.guarded[0]?.authorRoleIds).toBeNull();
  });

  it.each([
    ['with the switches still to read', false],
    ['with the switches read', true],
  ])('records the create before its delete while the guard still waits, %s', async (_, warm) => {
    const test = setup({ check: () => new Promise(() => undefined) });
    if (warm) {
      test.send(removal(9), 'MESSAGE_DELETE');
      await settle();
    }

    test.send(create(1));
    test.send(removal(1), 'MESSAGE_DELETE');
    test.send({ ...removal(1), ids: ['1', '2'] }, 'MESSAGE_DELETE_BULK');
    await vi.advanceTimersByTimeAsync(RECORD_DELAY_MS);

    expect(test.events.filter((event) => event.kind !== 'deleted' || !event.messageIds.includes('9'))).toMatchObject([
      { kind: 'created', messageId: '1' },
      { kind: 'deleted', messageIds: ['1'], bulk: false },
      { kind: 'deleted', messageIds: ['1', '2'], bulk: true },
    ]);
  });

  // The read resolves from memory, so the switches are set some microtasks before the waiting events run.
  it('keeps the order when an event arrives between the switches and what waited for them', async () => {
    for (let turns = 1; turns <= 12; turns += 1) {
      const test = setup();
      test.send(create(1));
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      test.send(removal(1), 'MESSAGE_DELETE');
      await test.pipeline.idle();

      expect(test.events.map((event) => event.kind)).toEqual(['created', 'deleted']);
    }
  });

  it('records what an action of the guard removed, with the rule', async () => {
    const test = setup({
      check: async (message) => async () => ({
        rule: 'bait',
        messages: [{ channelId: CHANNEL, messageId: message.messageId }],
      }),
    });

    test.send(create(1));
    await vi.advanceTimersByTimeAsync(RECORD_DELAY_MS);

    expect(test.events).toMatchObject([
      { kind: 'created', messageId: '1' },
      { kind: 'removed', guildId: GUILD, rule: 'bait', messageIds: ['1'] },
    ]);
  });

  it('gives the guard its place back before the consumers run, and bounds those apart', async () => {
    const test = setup({ consume: () => new Promise(() => undefined) });
    const sent = MESSAGE_LIMITS.consuming.perServer + 2;

    for (let id = 0; id < sent; id += 1) {
      test.send(create(id));
      await settle();
    }

    expect(test.check).toHaveBeenCalledTimes(sent);
    expect(test.dropped()).toEqual([{ guildId: GUILD, kind: 'consume', count: 2 }]);
  });

  it('writes a full batch at once and the rest after the delay', async () => {
    const test = setup({ enabled: async ({ moduleId }) => moduleId === 'message-log' });

    for (let id = 0; id <= RECORD_BATCH; id += 1) test.send(create(id));
    await settle();
    expect(test.record.mock.calls.map(([batch]) => batch.length)).toEqual([RECORD_BATCH]);
    await vi.advanceTimersByTimeAsync(RECORD_DELAY_MS);

    expect(test.record.mock.calls.map(([batch]) => batch.length)).toEqual([RECORD_BATCH, 1]);
  });

  it('writes a refused batch again one by one, and loses only what still fails', async () => {
    const written: string[] = [];
    const test = setup({
      enabled: async ({ moduleId }) => moduleId === 'message-log',
      record: async (batch) => {
        const ids = batch.map((event) => (event.kind === 'created' ? event.messageId : ''));
        if (ids.includes('2')) throw Object.assign(new Error('refused'), { severity: 'ERROR', code: '23514' });
        written.push(...ids);
      },
    });

    for (const id of [1, 2, 3]) test.send(create(id));
    await test.pipeline.idle();

    expect(written).toEqual(['1', '3']);
    expect(test.dropped()).toMatchObject([{ guildId: GUILD, kind: 'record_failed', count: 1 }]);
  });

  it.each<[string, object]>([
    ['never answered', {}],
    ['is shutting down', { severity: 'FATAL', code: '57P01' }],
  ])('tries a batch twice, and no more, when the database %s', async (_, fields) => {
    const record = vi.fn(async () => {
      throw Object.assign(new Error('gone'), fields);
    });
    const test = setup({ enabled: async ({ moduleId }) => moduleId === 'message-log', record });

    for (const id of [1, 2, 3]) test.send(create(id));
    await test.pipeline.idle();

    expect(record).toHaveBeenCalledTimes(2);
    expect(test.dropped()).toMatchObject([{ guildId: GUILD, kind: 'record_failed', count: 3 }]);
  });

  it('tells the record stage what it lost, and nothing of what other stages lost', async () => {
    const lost = vi.fn();
    const test = setup({
      lost,
      check: async () => {
        throw new Error('guard broke');
      },
    });

    test.send(create(1));
    test.send(create(2, { channel_id: '599999999999999999' }));
    await settle();
    test.dropped();

    expect(lost.mock.calls).toEqual([[GUILD, 1]]);
  });

  it('loses nothing to a connection dropped once', async () => {
    const record = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('gone'));
    const test = setup({ enabled: async ({ moduleId }) => moduleId === 'message-log', record });

    for (const id of [1, 2, 3]) test.send(create(id));
    await test.pipeline.idle();

    expect(record).toHaveBeenCalledTimes(2);
    expect(test.dropped()).toEqual([]);
  });

  it('keeps a place for what a rule removed when the share of the server is full', async () => {
    let release = () => {};
    let stall = true;
    const test = setup({
      check: async (message) =>
        message.messageId === '1'
          ? async () => ({ rule: 'bait', messages: [{ channelId: CHANNEL, messageId: '1' }] })
          : null,
      record: async () => {
        if (!stall) return;
        stall = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });

    test.send(removal(0), 'MESSAGE_DELETE');
    await vi.advanceTimersByTimeAsync(RECORD_DELAY_MS);
    for (let id = 1; id <= MESSAGE_LIMITS.records.perServer; id += 1) test.send(create(id));
    await settle();
    release();
    await test.pipeline.idle();

    expect(test.events.filter((event) => event.kind === 'removed')).toHaveLength(1);
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['the host did not ask for it', { messageContent: false }],
    ['the module does not declare it, though the host asked', { intents: ['GuildMessages'] }],
  ])('records no text and shows the guard none when %s', async (_, options) => {
    const test = setup(options);
    const edit = { ...removal(1), content: MARKED, edited_timestamp: '2026-01-01T00:00:01+00:00' };

    // A message that mentions the bot still arrives with its text.
    test.send(create(1));
    test.send(edit, 'MESSAGE_UPDATE');
    test.send(removal(1), 'MESSAGE_DELETE');
    await test.pipeline.idle();

    expect(test.guarded).toMatchObject([{ content: null }]);
    expect(test.events.map((event) => event.kind)).toEqual(['deleted']);
  });

  it('logs no text, whatever fails', async () => {
    const fail = async (): Promise<never> => {
      // A code of one word is logged, as real codes are no content; one of several words is not.
      throw Object.assign(new Error(MARKED), { code: MARKED.replaceAll('-', ' ') });
    };
    const test = setup({ record: fail, consume: fail, check: async (message) => (message.messageId === '1' ? fail : null) });
    const broken = setup({ check: fail });

    test.send(create(1));
    test.send(create(2));
    test.send(create(3, { timestamp: MARKED }));
    broken.send(create(4));
    await test.pipeline.idle();
    await broken.pipeline.idle();

    const logged = [...test.dropped(), ...broken.dropped()];
    expect(logged.map((fields) => fields['kind']).sort()).toEqual(
      ['action_failed', 'check_failed', 'consume_failed', 'record_failed', 'unreadable'],
    );
    expect(JSON.stringify([test.entries, broken.entries])).not.toContain('zebra');
  });

  it('counts a guard that throws at once, gives its place back and checks the next message', async () => {
    const test = setup();
    test.check.mockImplementation(() => {
      throw new Error('at once');
    });
    const sent = MESSAGE_LIMITS.handling.perServer + 1;

    // The first waits for the switches, the others do not.
    for (let id = 0; id < sent; id += 1) {
      test.send(create(id));
      await settle();
    }

    expect(test.check).toHaveBeenCalledTimes(sent);
    expect(test.consume).not.toHaveBeenCalled();
    expect(test.dropped()).toMatchObject([{ guildId: GUILD, kind: 'check_failed', count: sent }]);
  });

  it('counts an action, a consumer and a record handler that throw at once', async () => {
    const fail = (): never => {
      throw new Error('at once');
    };
    const test = setup({ check: async (message) => (message.messageId === '1' ? fail : null) });
    test.consume.mockImplementation(fail);
    test.record.mockImplementation(fail);

    test.send(create(1));
    test.send(create(2));
    await test.pipeline.idle();

    expect(test.dropped().map(({ kind }) => kind).sort()).toEqual(['action_failed', 'consume_failed', 'record_failed']);
  });

  it('refuses at boot a second guard, and a module that handles messages without the intent', () => {
    const guard: MessageHandler = { stage: 'guard', check: async () => null };
    const build = (modules: InstalledModule[]) => () =>
      createMessagePipeline({
        modules,
        isModuleEnabled: async () => true,
        isAllowedGuild: () => true,
        channelPlace: () => null,
        messageContent: false,
        logger: recordingLogger().logger,
      });
    const deaf = moduleOf('deaf', guard);

    expect(build([moduleOf('one', guard), moduleOf('two', guard)])).toThrow('only one module');
    expect(build([{ ...deaf, manifest: { id: 'deaf', data: NO_MEMBER_DATA } }])).toThrow('without GuildMessages');
  });
});

describe('a flood of one server', () => {
  const flood = (send: (data: unknown) => void, from = 0) => {
    for (let id = from; id < from + 100_000; id += 1) send(create(id));
  };

  it('keeps what waits within the bounds, and lets another server go on', async () => {
    // Nothing the guard or the writer is asked for ever ends for the flooding server.
    const hang = new Promise<never>(() => undefined);
    let writes = 0;
    const test = setup({
      check: async (message) => (message.guildId === GUILD ? hang : null),
      record: async () => {
        writes += 1;
        if (writes === 2) await hang;
      },
    });
    // Both servers' switches are read before the flood.
    test.send(removal(1), 'MESSAGE_DELETE');
    test.send(removal(1, OTHER_GUILD), 'MESSAGE_DELETE');
    await vi.advanceTimersByTimeAsync(RECORD_DELAY_MS);

    flood(test.send);
    test.send(create(1, { guild_id: OTHER_GUILD }));
    test.send(removal(1, OTHER_GUILD), 'MESSAGE_DELETE');
    await settle();

    expect(test.check).toHaveBeenCalledTimes(MESSAGE_LIMITS.handling.perServer + 1);
    expect(test.consumed).toMatchObject([{ guildId: OTHER_GUILD }]);
    const dropped = test.dropped();
    // One batch is with the writer, which hangs; the share of the queue is full behind it.
    const kept = RECORD_BATCH + MESSAGE_LIMITS.records.perServer;
    expect(dropped).toContainEqual({ guildId: GUILD, kind: 'record', count: 100_000 - kept });
    expect(dropped).toContainEqual({
      guildId: GUILD,
      kind: 'handling',
      count: 100_000 - MESSAGE_LIMITS.handling.perServer,
    });
    expect(dropped.filter((fields) => fields['guildId'] === OTHER_GUILD)).toEqual([]);
  });

  it('keeps places for the deletes of a server whose share is full, and gives them back', async () => {
    let release = () => {};
    let stall = false;
    const test = setup({
      enabled: async ({ moduleId }) => moduleId === 'message-log',
      record: async () => {
        if (!stall) return;
        stall = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });

    for (let round = 0; round < 2; round += 1) {
      stall = true;
      test.send(removal(0), 'MESSAGE_DELETE');
      await vi.advanceTimersByTimeAsync(RECORD_DELAY_MS);
      for (let id = 0; id < MESSAGE_LIMITS.records.perServer; id += 1) test.send(create(id));
      for (let id = 0; id <= MESSAGE_LIMITS.deletions.perServer; id += 1) test.send(removal(id), 'MESSAGE_DELETE');
      release();
      await test.pipeline.idle();
    }

    // In each round one delete started the writer, and of the others one had no place.
    const deletes = test.events.filter((event) => event.kind === 'deleted');
    expect(deletes).toHaveLength(2 * (1 + MESSAGE_LIMITS.deletions.perServer));
    expect(test.dropped()).toEqual([{ guildId: GUILD, kind: 'record', count: 2 }]);
  });

  it('writes the other server after at most the share of the flooding one', async () => {
    const test = setup({ enabled: async ({ moduleId }) => moduleId === 'message-log' });

    flood(test.send);
    test.send(create(1, { guild_id: OTHER_GUILD }));
    test.send(removal(1, OTHER_GUILD), 'MESSAGE_DELETE');
    await test.pipeline.idle();

    const others = test.events.filter((event) => event.guildId === OTHER_GUILD);
    expect(others.map((event) => event.kind)).toEqual(['created', 'deleted']);
    expect(test.events.length - others.length).toBeLessThanOrEqual(MESSAGE_LIMITS.records.perServer + RECORD_BATCH);
    expect(test.dropped()).toMatchObject([{ guildId: GUILD, kind: 'waiting' }]);
  });

  it('bounds what all servers hold together, and takes again once a place is free', () => {
    const { total, perServer } = MESSAGE_LIMITS.records;
    const shares = createShares(MESSAGE_LIMITS.records);
    for (let server = 0; server < total / perServer; server += 1) {
      for (let taken = 0; taken < perServer; taken += 1) expect(shares.take(`${server}`)).toBe(true);
    }

    expect(shares.take('sixth')).toBe(false);
    shares.release('0');
    expect(shares.take('sixth')).toBe(true);
  });

  it('bounds the actions of one server, and runs those of another', async () => {
    const run: string[] = [];
    const test = setup({
      check: async (message) => async () => {
        run.push(message.guildId);
        if (message.guildId === GUILD) await new Promise<never>(() => undefined);
      },
    });

    for (let id = 0; id < 500; id += 1) test.send(create(id));
    test.send(create(1, { guild_id: OTHER_GUILD }));
    await settle();

    // One lane per server: the first action of the flooding one hangs, the other server's runs.
    expect(run).toEqual([GUILD, OTHER_GUILD]);
    expect(test.dropped()).toContainEqual({
      guildId: GUILD,
      kind: 'action',
      count: 500 - MESSAGE_LIMITS.actions.perServer,
    });
  });
});
