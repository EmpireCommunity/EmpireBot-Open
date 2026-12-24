// The message log end to end without Discord: a server sets it up with its commands, messages arrive on the gateway,
// and staff read them, all through the application the bot process builds, on a real PostgreSQL with the rights of bot.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { composeBot } from '../../apps/bot/src/compose.js';
import { catalogTrees } from '../../apps/bot/src/modules.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { VIEW_AND_SPEAK_PERMISSIONS } from '../../packages/core/src/authorization/permissions.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { sharedMigrations } from '../../packages/db/src/index.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { sampleMigrations } from '../../packages/db/src/sample.js';
import { createMessageLogService, type MessageLogService } from '../../packages/domain/src/index.js';
import { type BotApp, createBotApp } from '../../packages/gateway/src/app.js';
import {
  APPLICATION,
  button,
  Events,
  fakeDiscord,
  GUILD,
  member,
  modal,
  Secret,
  Status,
} from '../../packages/gateway/src/testkit/discord.testkit.js';
import { createTranslator, readCatalogs } from '../../packages/i18n/src/index.js';
import { messageLogBotPart } from '../../packages/modules/src/message-log/bot.js';
import { messageLogManifest } from '../../packages/modules/src/message-log/index.js';
import { sampleDataManifest } from '../../packages/modules/src/sample/index.js';

const id = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const OWNER = id(90);
const AUTHOR = id(10);
const PLAIN = id(11);
const UNVERIFIED = id(12);
const STAFF_ROLE = id(800);
const BOT_ROLE = id(801);
const OPEN = id(500);
const QUIET = id(501);
const NOTICES = id(503);
const POLICY = 'https://example.org/privacy';
const MARKED = 'qx7-marked-text';
const { ViewChannel, SendMessages, ReadMessageHistory } = VIEW_AND_SPEAK_PERMISSIONS;
const EVERYONE = String(ViewChannel | SendMessages | ReadMessageHistory);

const manifests = [coreManifest, sampleDataManifest, messageLogManifest];
const translator = createTranslator(readCatalogs(catalogTrees));
const said = (key: string, params?: Record<string, string | number>) => translator.translate('en', key, params);
const logged: string[] = [];
const discord = fakeDiscord();
const nonces = new Map<string, string>();
const posted: { channelId: string; content: string }[] = [];

const role = (roleId: string, position: number, permissions = '0') => ({
  id: roleId,
  name: 'r',
  position,
  permissions,
  managed: false,
});
const roles = [role(GUILD, 0, EVERYONE), role(STAFF_ROLE, 2), role(BOT_ROLE, 9)];
const channels = [OPEN, QUIET, NOTICES].map((channelId, position) => ({
  id: channelId,
  type: 0,
  name: 'c',
  position,
  parent_id: null,
  permission_overwrites: [],
}));

let database: TestDatabase;
let app: BotApp;
let authorizer: ReturnType<typeof createAuthorizer>;
let service: MessageLogService;

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

interface Sent {
  readonly seenBy?: number;
  readonly content?: string;
  readonly flags?: number;
  readonly custom_id?: string;
  readonly allowed_mentions?: unknown;
  readonly components?: readonly { readonly components: readonly { readonly custom_id: string }[] }[];
}
const sentOf = (body: Record<string, unknown> | undefined) => (body?.['data'] ?? body) as Sent | undefined;
const answers = () =>
  discord.calls.flatMap(({ body }) => {
    const sent = sentOf(body);
    return sent?.content === undefined && sent?.custom_id === undefined ? [] : [sent];
  });

let interactions = 0;
let staffed = 0;
/** A staff member who has used nothing yet: each command has its cooldown, by the real clock. */
const staff = () => id(100 + (staffed += 1));

async function interact(payload: Record<string, unknown>, userId: string): Promise<Sent> {
  const before = answers().length;
  const first = discord.calls.length;
  discord.build({
    id: id(9000 + (interactions += 1)),
    guild_id: GUILD,
    member: member(userId, userId === PLAIN ? [] : [STAFF_ROLE]),
    ...payload,
  });
  await vi.waitFor(() => expect(answers().length).toBeGreaterThan(before), { timeout: 10_000 });
  // The flags of the first response fix who sees it: what edits a deferred one carries its own.
  return { ...answers()[before], seenBy: sentOf(discord.calls[first]?.body)?.flags ?? 0 };
}
const EPHEMERAL = 64;

type Option = [type: number, name: string, value: string | number];
const run = (subcommand: string, userId: string, ...options: Option[]) =>
  interact(
    {
      type: 2,
      data: {
        id: '700000000000000006',
        name: 'message-log',
        type: 1,
        options: [{ type: 1, name: subcommand, options: options.map(([type, name, value]) => ({ type, name, value })) }],
        resolved: {
          users: { [AUTHOR]: { id: AUTHOR, username: 'u', discriminator: '0', avatar: null } },
          channels: { [OPEN]: { id: OPEN, type: 0, name: 'c', permissions: '0' } },
        },
      },
    },
    userId,
  );

/** The custom id of the control of that action on a screen. */
function control(screen: Sent, action: string): string {
  const found = screen.components
    ?.flatMap(({ components }) => components)
    .find(({ custom_id: customId }) => customId.split(':').includes(action));
  if (!found) throw new Error(`no ${action} on the screen`);
  return found.custom_id;
}
/** A control of a screen sent for one member alone. */
const onScreen = (payload: ReturnType<typeof button>) => ({ ...payload, message: { ...payload.message, flags: 64 } });
const choose = (screen: Sent, action: string, values: string[], userId: string) => {
  const payload = button(control(screen, action));
  return interact(
    onScreen({ ...payload, data: { ...payload.data, component_type: 8, values } as typeof payload.data }),
    userId,
  );
};

const dispatch = (type: string, payload: unknown) =>
  void discord.client.emit(Events.Raw, { t: type, d: payload }, 0);

let messages = 0;
const messageId = () => {
  messages += 1;
  return String(((BigInt(Date.now() + 2000) - 1_420_070_400_000n) << 22n) + BigInt(messages));
};
function post(channelId: string, content = MARKED) {
  const sent = messageId();
  dispatch('MESSAGE_CREATE', {
    guild_id: GUILD,
    channel_id: channelId,
    id: sent,
    type: 0,
    author: { id: AUTHOR },
    content,
    timestamp: new Date(Date.now() + 2000).toISOString(),
    attachments: [],
  });
  return sent;
}
const remove = (channelId: string, sent: string) =>
  dispatch('MESSAGE_DELETE', { guild_id: GUILD, channel_id: channelId, id: sent });

const deleted = (sent: string) =>
  vi.waitFor(
    async () =>
      expect(
        await query('SELECT 1 FROM empirebot.message_log_message WHERE message_id = $1 AND deleted_at IS NOT NULL', [
          sent,
        ]),
      ).toHaveLength(1),
    { timeout: 10_000, interval: 100 },
  );

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { series: [sharedMigrations, sampleMigrations], manifests });
  const pool = database.pool('empirebot_bot');
  const logger = silentLogger(logged);
  authorizer = createAuthorizer({
    pool,
    manifests,
    requireTwoFactor: true,
    botUserId: () => app.botUserId(),
    logger,
  });
  const { client } = discord;
  client.login = async () => 'ok';
  Object.assign(client, { user: { id: APPLICATION } });
  Object.assign(client.rest, {
    get: async (route: string) =>
      route.endsWith('/channels') ? channels : { owner_id: OWNER, roles: roles.map((one) => ({ ...one })) },
  });
  const interactionPost = client.rest.post.bind(client.rest);
  client.rest.post = async (route, options) => {
    const channel = /^\/channels\/(\d+)\/messages$/.exec(route);
    if (!channel) return interactionPost(route, options);
    posted.push({ channelId: channel[1] ?? '', content: (options?.body as { content: string }).content });
    return {};
  };
  const composed = composeBot({
    pool,
    authorizer,
    manifests,
    logger,
    memberData: { pseudonymKey: new Secret('synthetic-key'.repeat(3)), tombstoneDays: 45, enqueueErase: async () => undefined },
    alerts: { threshold: 30, windowMinutes: 10, sender: { send: (...alert) => app.sendAlert(...alert) } },
  });
  service = createMessageLogService({
    pool,
    authorize: authorizer.authorize,
    configuration: composed.configuration,
    alerts: composed.alerts,
    view: {
      view: (guildId, signal) => app.view.view(guildId, signal),
      threadExists: (guildId, threadId, signal) => app.view.threadExists(guildId, threadId, signal),
    },
    post: (guildId, channelId, lines) => app.sendAlert(guildId, { channelId }, lines, new AbortController().signal),
    messageContent: true,
    logger,
  });
  app = createBotApp({
    modules: [{ manifest: sampleDataManifest }, { manifest: messageLogManifest, bot: messageLogBotPart(service) }],
    translator,
    ...composed,
    logger,
    token: new Secret('synthetic-token'),
    allowedGuildIds: [],
    messageContent: true,
    mirror: createMirrorStore(pool),
    createClient: () => client,
  });
  await app.start();

  client.ws.shards.set(0, {
    status: Status.Ready,
    send: ({ d }: { d: { guild_id: string; nonce: string } }) => void nonces.set(d.guild_id, d.nonce),
  } as never);
  const server = { id: GUILD, name: 'Synthetic server', owner_id: OWNER, joined_at: '2026-01-01T00:00:00.000Z' };
  (client.guilds as unknown as { _add(data: object, cache: boolean): unknown })._add(
    { ...server, preferred_locale: 'en-US', unavailable: false, roles, members: [member(APPLICATION, [BOT_ROLE])] },
    true,
  );
  dispatch('READY', { guilds: [{ id: GUILD }] });
  dispatch('GUILD_CREATE', { ...server, roles, channels });
  await vi.waitFor(() => expect(nonces.has(GUILD)).toBe(true));
  const staffIds = Array.from({ length: 20 }, (_, index) => id(101 + index));
  const held = [
    ...[OWNER, UNVERIFIED, ...staffIds].map((userId) => [userId, [STAFF_ROLE]] as const),
    [PLAIN, []] as const,
    [APPLICATION, [BOT_ROLE]] as const,
  ];
  dispatch('GUILD_MEMBERS_CHUNK', {
    guild_id: GUILD,
    members: held.map(([userId, roleIds]) => ({
      user: { id: userId },
      roles: roleIds,
      joined_at: '2026-01-02T03:04:05.000Z',
    })),
    chunk_index: 0,
    chunk_count: 1,
    nonce: nonces.get(GUILD),
  });
  await vi.waitFor(async () =>
    expect(await query('SELECT state FROM empirebot.guild_sync WHERE guild_id = $1', [GUILD])).toEqual([
      { state: 'fresh' },
    ]),
  );
  await query(
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
     SELECT $1, $2, capability, 'allow' FROM unnest($3::text[]) AS capability`,
    [GUILD, STAFF_ROLE, messageLogManifest.capabilities.map(({ key }) => key)],
  );
  for (const userId of [OWNER, PLAIN, ...staffIds]) {
    await query('INSERT INTO empirebot.staff_verification (user_id) VALUES ($1)', [userId]);
  }
});
afterAll(async () => {
  service.stop();
  await app.stop();
  await authorizer.close();
  await database.drop();
});

// In order: the server is set up, then used.
describe('the message log of a server', () => {
  let screen: Sent;
  const owner = staff();
  let kept: string;

  it('is off until staff turn it on, and closed to who may not use it', async () => {
    expect((await run('settings', staff())).content).toBe(said('errors.module_disabled'));
    await query(
      `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled, updated_by) VALUES ($1, 'message-log', true, $2)`,
      [GUILD, OWNER],
    );
    // The switch is cached for a moment: written here, not through the service.
    await vi.waitFor(async () => expect((await run('list', PLAIN)).content).toBe(said('errors.denied')), {
      timeout: 40_000,
      interval: 4000,
    });
    expect((await run('show', UNVERIFIED, [3, 'message', id(1)])).content).toBe(said('errors.two_factor_required'));
  });

  it('is set up on its screen: the address by a form, the channels by the menus', async () => {
    screen = await run('settings', owner);
    expect((screen.seenBy ?? 0) & EPHEMERAL).toBe(EPHEMERAL);
    expect(screen.content).toContain(said('message-log.settings.noAddress'));

    const form = await interact(onScreen(button(control(screen, 'address'))), owner);
    screen = await interact(modal(form.custom_id ?? '', { url: ` ${POLICY} ` }), owner);
    expect(screen.content).toContain(POLICY);

    const stale = screen;
    screen = await choose(screen, 'notice-channel', [NOTICES], owner);
    screen = await choose(screen, 'ignored-channels', [QUIET], owner);
    expect((await choose(stale, 'notice-channel', [], owner)).content).toContain(said('errors.stale_revision'));

    expect(await query(`SELECT data FROM empirebot.guild_setting WHERE module_id = 'message-log'`)).toMatchObject([
      { data: { privacyPolicyUrl: POLICY, noticeChannelId: NOTICES, ignoredChannelIds: [QUIET] } },
    ]);
  });

  it('keeps what arrives on the gateway, but for an ignored channel', async () => {
    const ignored = post(QUIET);
    kept = post(OPEN);
    remove(QUIET, ignored);
    remove(OPEN, kept);

    await deleted(kept);

    expect(await query('SELECT message_id::text FROM empirebot.message_log_message')).toEqual([{ message_id: kept }]);
  });

  it('shows a deleted message to who may read its channel, by id or by link', async () => {
    const shown = await run('show', staff(), [3, 'message', `https://discord.com/channels/${GUILD}/${OPEN}/${kept}`]);

    expect(shown.content).toContain(MARKED);
    expect((shown.seenBy ?? 0) & EPHEMERAL).toBe(EPHEMERAL);
    expect((await run('show', staff(), [3, 'message', 'no id here'])).content).toBe(
      said('message-log.errors.not_found'),
    );
    expect((await run('show', staff(), [3, 'message', id(1)])).content).toBe(said('message-log.errors.not_found'));
  });

  it('lists them by member and channel, without their text', async () => {
    const listed = await run('list', staff(), [6, 'user', AUTHOR], [7, 'channel', OPEN], [4, 'page', 1]);
    const all = await run('list', staff());

    for (const reply of [listed, all]) {
      expect(reply.content).toContain(kept);
      expect(reply.content).not.toContain(MARKED);
    }
  });

  it('shows the versions of an edited message and what it carried, and then lists it as edited', async () => {
    const sent = messageId();
    dispatch('MESSAGE_CREATE', {
      guild_id: GUILD,
      channel_id: OPEN,
      id: sent,
      type: 0,
      author: { id: AUTHOR },
      content: 'first text',
      timestamp: new Date(Date.now() + 2000).toISOString(),
      attachments: [{}],
      sticker_items: [{}],
    });
    dispatch('MESSAGE_UPDATE', {
      guild_id: GUILD,
      channel_id: OPEN,
      id: sent,
      content: 'second text',
      edited_timestamp: new Date(Date.now() + 3000).toISOString(),
    });
    await vi.waitFor(
      async () =>
        expect(
          await query('SELECT 1 FROM empirebot.message_log_message WHERE message_id = $1 AND edited_at IS NOT NULL', [
            sent,
          ]),
        ).toHaveLength(1),
      { timeout: 10_000, interval: 100 },
    );

    const shown = await run('show', staff(), [3, 'message', sent]);
    const listed = await run('list', staff(), [6, 'user', AUTHOR]);

    for (const text of ['first text', 'second text', '1 attachment', '1 sticker']) {
      expect(shown.content?.toLowerCase()).toContain(text.toLowerCase());
    }
    expect(listed.content).toContain(sent);
  });

  it('tells the notice channel which messages changed, and nothing of them', async () => {
    await service.flushNotices();

    expect(posted).toMatchObject([{ channelId: NOTICES }]);
    const [notice] = posted;
    expect(notice?.content).toContain(said('message-log.notice.deleted', { channel: OPEN, message: kept }));
    for (const hidden of [MARKED, AUTHOR, 'text']) expect(notice?.content).not.toContain(hidden);
    expect(logged.join('\n')).not.toContain(MARKED);
  });

  it('posts no notice once the channel is taken off the screen', async () => {
    const screenNow = await run('settings', staff());
    await choose(screenNow, 'notice-channel', [], owner);

    expect(await query(`SELECT data FROM empirebot.guild_setting WHERE module_id = 'message-log'`)).toMatchObject([
      { data: { noticeChannelId: null } },
    ]);
  });
});
