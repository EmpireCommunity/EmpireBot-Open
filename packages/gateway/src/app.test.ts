import type { MirrorStore } from '@empirecommunity/bot-contracts';
import { exitCodeFor, Secret } from '@empirecommunity/bot-core';
import { createTranslator } from '@empirecommunity/bot-i18n';
import { Client, type ClientOptions, Events, GatewayIntentBits, RESTEvents, Routes, Status } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type BotAppOptions, createBotApp } from './app.js';
import { REQUEST_GAP_MS } from './member-sync.js';
import {
  CHANNEL,
  fakeDiscord,
  labBot,
  labCatalogs,
  labManifest,
  openPorts,
  openServices,
  present,
  recordingLogger,
  slash,
} from './testkit/discord.testkit.js';

const ALLOWED = '100000000000000001';
const STRANGER = '100000000000000009';
const EVERYONE = { id: ALLOWED, name: '@everyone', position: 0, permissions: '0', managed: false };

/** The app with every client it creates kept, and `login` and the REST calls replaced. */
function start(
  options: {
    login?: (token?: string) => Promise<string>;
    allowedGuildIds?: string[];
    reachedShards?: boolean;
    markAllStale?: () => Promise<void>;
  } = {},
) {
  const clients: Client[] = [];
  const given: ClientOptions[] = [];
  const login = vi.fn(options.login ?? (async () => 'ok'));
  const leave = vi.fn<(route: string) => Promise<void>>(async () => undefined);
  const markAllStale = vi.fn(options.markAllStale ?? (async () => undefined));
  const markLeftExcept = vi.fn<MirrorStore['markLeftExcept']>(async () => undefined);
  const { logger, entries } = recordingLogger();
  const ports = openPorts();
  const createClient: NonNullable<BotAppOptions['createClient']> = (clientOptions) => {
    const client = new Client(clientOptions);
    // The library makes its shards once Discord has said where to connect, before the first connection.
    client.login = async (token) => {
      if (options.reachedShards) setShards(client, Status.Connecting);
      return login(token);
    };
    Object.assign(client.rest, { delete: leave });
    clients.push(client);
    given.push(clientOptions);
    return client;
  };
  const app = createBotApp({
    modules: [{ manifest: labManifest, bot: labBot() }],
    translator: createTranslator(labCatalogs()),
    ports,
    services: openServices(),
    alerts: { deliver: async () => undefined, lost: () => undefined },
    logger,
    token: new Secret('synthetic-token'),
    allowedGuildIds: options.allowedGuildIds ?? [],
    mirror: {
      markAllStale,
      markLeftExcept,
      saveGuild: async () => [],
      markStale: async () => undefined,
      heartbeat: async () => undefined,
    } as Partial<MirrorStore> as MirrorStore,
    createClient,
  });
  const current = () => present(clients.at(-1));
  return { app, current, clients, given, login, leave, markAllStale, markLeftExcept, entries, ports };
}

const failing = (code: string) => async (): Promise<string> => {
  throw Object.assign(new Error('refused'), { code });
};

const outcome = (fatal: Promise<never>) => Promise.race([fatal, Promise.resolve('running')]);

const setShards = (client: Client, ...statuses: Status[]) => {
  statuses.forEach((status, id) => client.ws.shards.set(id, { status } as never));
};

const cacheGuild = (client: Client, id: string) => {
  client.guilds.cache.set(id, { id } as never);
};

afterEach(() => vi.useRealTimers());

describe('gateway lifecycle', () => {
  it('asks only for the intents of the manifests, allows no mention and takes no partials', async () => {
    const test = start();

    await test.app.start();

    expect(test.given[0]?.intents).toEqual([GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]);
    expect(test.given[0]?.allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(test.given[0]?.partials).toBeUndefined();
    expect(test.login).toHaveBeenCalledWith('synthetic-token');
  });

  it('asks nothing of Discord about a server it is not in', async () => {
    const test = start();
    await test.app.start();
    const person = { guildId: '1', userId: '2' };

    await expect(test.app.moderation.member(person)).rejects.toThrow();
    const signal = new AbortController().signal;
    expect(await test.app.moderation.directMessage(person, { key: 'lab.x' }, signal)).toBe(false);
  });

  it('is connected only while every shard is ready', async () => {
    const test = start();
    expect(test.app.isConnected()).toBe(false);
    await test.app.start();
    expect(test.app.isConnected()).toBe(false);

    setShards(test.current(), Status.Ready, Status.Ready);
    expect(test.app.isConnected()).toBe(true);
    setShards(test.current(), Status.Ready, Status.Resuming);
    expect(test.app.isConnected()).toBe(false);

    setShards(test.current(), Status.Ready, Status.Ready);
    await test.app.stop();
    expect(test.app.isConnected()).toBe(false);
  });

  it('ends with the configuration exit code when the token is refused, without retrying', async () => {
    const test = start({ login: failing('TokenInvalid') });

    await test.app.start();

    const error = await test.app.fatal.catch((reason: unknown) => reason);
    expect(exitCodeFor(error)).toBe(78);
    expect(test.login).toHaveBeenCalledOnce();
    expect(String(error)).not.toContain('synthetic-token');
  });

  it.each([false, true])('keeps the token out of the log when an error quotes it (shards: %s)', async (reachedShards) => {
    const quoting = async (token?: string): Promise<string> => {
      throw Object.assign(new Error(`refused ${token}`), { code: 'ENOTFOUND' });
    };
    const test = start({ login: quoting, reachedShards });

    const connecting = test.app.start();
    await vi.waitFor(() => expect(test.entries.some(({ level }) => level !== 'info')).toBe(true));
    await test.app.stop();
    await connecting;

    expect(test.login).toHaveBeenCalledWith('synthetic-token');
    expect(JSON.stringify(test.entries)).not.toContain('synthetic-token');
  });

  it('hands the router the thread parent the payload carried, for a channel the library does not hold', async () => {
    const test = start();
    await test.app.start();
    const thread = { id: '100000000000000003', type: 12 };
    const interaction = fakeDiscord().build({ ...slash('echo', [{ type: 3, name: 'text', value: 'x' }]), channel: thread });
    // Its answer goes nowhere: the interaction belongs to another client.
    Object.assign(interaction.client.rest, { post: async () => undefined });
    const raw = { t: 'INTERACTION_CREATE', d: { id: interaction.id, channel: { ...thread, parent_id: CHANNEL } } };

    test.current().emit(Events.Raw, raw, 0);
    test.current().emit(Events.InteractionCreate, interaction);

    await vi.waitFor(() => expect(test.ports.authorize).toHaveBeenCalled());
    expect(test.ports.authorize.mock.calls[0]?.[0].interaction).toMatchObject({ threadParentId: CHANNEL });
    await test.app.stop();
  });

  it.each<[string, string[], number]>([
    ['open', [], 0],
    ['list', [ALLOWED], 1],
  ])('says once at start which servers it serves: %s', async (mode, allowedGuildIds, allowed) => {
    const test = start({ allowedGuildIds });

    await test.app.start();

    expect(test.entries.filter(({ event }) => event === 'guild.allow_list')).toEqual([
      { level: 'info', event: 'guild.allow_list', fields: { mode, allowed } },
    ]);
  });

  it('stays up and retries with a growing wait while Discord cannot be reached', async () => {
    vi.useFakeTimers();
    const test = start({ login: failing('ENOTFOUND') });

    const connecting = test.app.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.login).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(test.login).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9999);
    expect(test.login).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.login).toHaveBeenCalledTimes(3);

    await expect(outcome(test.app.fatal)).resolves.toBe('running');
    expect(test.entries.some(({ event }) => event === 'gateway.login_failed')).toBe(true);
    // Each attempt takes a new client: one that failed to log in has been destroyed.
    expect(new Set(test.clients).size).toBe(3);

    await test.app.stop();
    await connecting;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(test.login).toHaveBeenCalledTimes(3);
  });

  // The library keeps a shard that failed its first connection trying by itself, destroyed client or not: a retry
  // in the same process would add one more each time.
  it('ends the process, to start clean, when the first gateway connection fails', async () => {
    // What the library reports: the network errors it retries by itself never reach the login.
    const refusedUpgrade = async (): Promise<string> => {
      throw new Error('Unexpected server response: 503');
    };
    const test = start({ login: refusedUpgrade, reachedShards: true });

    await test.app.start();

    const error = await test.app.fatal.catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: 'the gateway connection failed' });
    expect(exitCodeFor(error)).toBe(1);
    expect(test.clients).toHaveLength(1);
  });

  it('does not log in before the mirror is marked stale', async () => {
    vi.useFakeTimers();
    let failures = 2;
    const markAllStale = async () => {
      if (failures-- > 0) throw Object.assign(new Error(), { code: '57P01' });
    };
    const test = start({ markAllStale });

    const connecting = test.app.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.login).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    await connecting;

    expect(test.markAllStale).toHaveBeenCalledTimes(3);
    expect(test.login).toHaveBeenCalledOnce();
  });

  it.each([4004, 4010, 4011, 4012, 4013, 4014])('ends on close code %i, which never reconnects', async (code) => {
    const test = start();
    await test.app.start();

    test.current().emit(Events.ShardDisconnect, { code } as never, 0);

    expect(exitCodeFor(await test.app.fatal.catch((reason: unknown) => reason))).toBe(78);
  });

  it.each<[string, boolean, number, boolean]>([
    ['a refused bot token', true, 401, true],
    ['a missing permission', true, 403, false],
    ['a refused interaction token', false, 401, false],
  ])('judges a REST answer: %s', async (_, auth, status, ends) => {
    const test = start();
    await test.app.start();

    test.current().rest.emit(RESTEvents.Response, { data: { auth } } as never, { status } as never);

    const result = await outcome(test.app.fatal).catch((reason: unknown) => String(reason));
    expect(result).toEqual(ends ? expect.stringContaining('DISCORD_BOT_TOKEN') : 'running');
  });

  it('marks the mirror stale before the login and after a new session, not after a resume', async () => {
    const test = start();
    await test.app.start();
    expect(test.markAllStale).toHaveBeenCalledTimes(1);
    expect(test.markAllStale.mock.invocationCallOrder[0]).toBeLessThan(present(test.login.mock.invocationCallOrder[0]));

    test.current().emit(Events.ShardResume, 0, 1);
    test.current().emit(Events.Raw, { t: 'RESUMED' }, 0);
    // At the start of the session: the library's own "shard ready" waits for the servers to arrive.
    test.current().emit(Events.Raw, { t: 'READY', d: { guilds: [{ id: ALLOWED }], shard: [0, 2] } }, 0);
    test.current().emit(Events.ShardReady, 0, undefined);

    await vi.waitFor(() => expect(test.markLeftExcept).toHaveBeenCalledWith([ALLOWED], { id: 0, count: 2 }));
    expect(test.markAllStale).toHaveBeenCalledTimes(2);
  });

  // The library drops the promise of a send, which rejects without a connection: the process would end.
  it('asks for members only on a shard that has a connection', async () => {
    const test = start();
    await test.app.start();
    const send = vi.fn();
    vi.useFakeTimers();
    test.current().ws.shards.set(0, { status: Status.Connecting, send } as never);
    const guild = { id: ALLOWED, name: 'a', owner_id: ALLOWED, channels: [], roles: [EVERYONE] };

    test.current().emit(Events.Raw, { t: 'GUILD_CREATE', d: guild }, 0);
    expect(send).not.toHaveBeenCalled();

    test.current().ws.shards.set(0, { status: Status.WaitingForGuilds, send } as never);
    test.current().emit(Events.Raw, { t: 'GUILD_CREATE', d: { ...guild, id: STRANGER } }, 0);
    vi.advanceTimersByTime(REQUEST_GAP_MS);
    expect(send).toHaveBeenCalledWith({
      op: 8,
      d: { guild_id: STRANGER, query: '', limit: 0, nonce: expect.stringMatching(/^[0-9a-f]{24}$/) },
    });
    await test.app.stop();
  });

  it('leaves the servers outside the allow list, and logs a failure to leave', async () => {
    const test = start({ allowedGuildIds: [ALLOWED] });
    await test.app.start();
    cacheGuild(test.current(), ALLOWED);
    cacheGuild(test.current(), STRANGER);

    test.current().emit(Events.ShardReady, 0, undefined);
    await vi.waitFor(() => expect(test.entries.some(({ event }) => event === 'guild.left')).toBe(true));
    expect(test.leave.mock.calls).toEqual([[Routes.userGuild(STRANGER)]]);

    test.leave.mockRejectedValueOnce(Object.assign(new Error(), { code: 50001 }));
    test.current().emit(Events.GuildCreate, { id: STRANGER } as never);
    await vi.waitFor(() => expect(test.entries.at(-1)?.event).toBe('guild.leave_failed'));
    expect(test.entries.at(-1)?.fields).toMatchObject({ guildId: STRANGER, code: '50001' });
  });

  it('keeps every server when there is no list', async () => {
    const test = start();
    await test.app.start();
    cacheGuild(test.current(), STRANGER);

    test.current().emit(Events.ShardReady, 0, undefined);
    test.current().emit(Events.GuildCreate, { id: STRANGER } as never);
    await test.app.stop();

    expect(test.leave).not.toHaveBeenCalled();
  });
});
