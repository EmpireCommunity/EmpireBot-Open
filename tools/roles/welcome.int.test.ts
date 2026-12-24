// Welcome and farewell (docs/contracts/joining-roles.md): gateway dispatches into the mirror, the greeter, the module
// and the real authorize and write services, on a real PostgreSQL with the rights of bot and a fake Discord.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type {
  BotPart,
  ChannelOverwrites,
  CommandContext,
  ComponentContext,
  MessageSpec,
  ModalContext,
  ModalSpec,
  ReplySpec,
} from '../../packages/contracts/src/index.js';
import { createAlertService } from '../../packages/core/src/alerts/service.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createConfigurationService } from '../../packages/core/src/services/configuration.js';
import type { Staff } from '../../packages/core/src/services/staff.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { loadServerSummary } from '../../packages/db/src/joining.js';
import { loadBlockedMembers } from '../../packages/db/src/member-state.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { createGreeter, type Greeter, GREETING_INTERVAL_MS } from '../../packages/domain/src/welcome/greeter.js';
import { createWelcomeSetup } from '../../packages/domain/src/welcome/setup.js';
import { createMirror, type Mirror } from '../../packages/gateway/src/mirror.js';
import { createRenderer, escapeText } from '../../packages/gateway/src/render.js';
import { createTranslator, readCatalogs, sharedCatalogDirectory } from '../../packages/i18n/src/index.js';
import { screenOf, welcomeBotPart } from '../../packages/modules/src/welcome/bot.js';
import { welcomeManifest } from '../../packages/modules/src/welcome/index.js';

const id = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const GUILD = id(1);
const OWNER = id(10);
const STAFF = id(11);
const BOT = id(13);
const ANA = id(20);
const BIA = id(21);
const CAIO = id(22);
const BOT_ROLE = id(100);
const MODS = id(104);
const CHANNEL = id(500);

const VIEW = 1n << 10n;
const TALK = VIEW | (1n << 11n);
const HOUR = 3_600_000;
// Free text of a member, which no message may carry.
const NAMES = { global_name: 'Join discord.gg/x', nick: '@everyone' };

const manifests = [coreManifest, welcomeManifest];
const owner: Staff = {
  actor: { kind: 'member', userId: OWNER },
  interaction: { actorRoleIds: [] },
};
const staff: Staff = {
  actor: { kind: 'member', userId: STAFF },
  interaction: { actorRoleIds: [MODS] },
};
const logger = silentLogger();
const translator = createTranslator(readCatalogs([sharedCatalogDirectory]), (key) => {
  throw new Error(`missing ${key}`);
});

let database: TestDatabase;
let authorizer: ReturnType<typeof createAuthorizer>;
let configuration: ReturnType<typeof createConfigurationService>;
let channels: readonly ChannelOverwrites[];
let posts: { content: string; users: readonly string[] }[];
let clock: number;
let bot: Bot;
const open: { mirror: Mirror; greeter: Greeter }[] = [];

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

interface Bot {
  part: ReturnType<typeof welcomeBotPart>;
  /** One dispatch, and everything it causes. */
  send(type: string, data: unknown): Promise<void>;
  /** The whole member list, as after a start. */
  sync(members: unknown[]): Promise<void>;
}

function start(): Bot {
  const pool = database.pool('empirebot_bot');
  const greeter = createGreeter({
    configuration,
    logger,
    now: () => clock,
    blockedAmong: (guildId, userIds) => loadBlockedMembers(pool, guildId, userIds),
    alerts: { tell: async () => true },
    escape: escapeText,
    server: (guildId) => loadServerSummary(pool, guildId),
    post: async (_, __, compose, users) =>
      void posts.push({
        content: compose((key, params) => translator.translate('en', key, params)),
        users,
      }),
  });
  const setup = createWelcomeSetup({
    pool,
    configuration,
    channels: async () => channels,
    botUserId: () => BOT,
  });
  const part = welcomeBotPart({ greeter, setup });
  const caused: Promise<void>[] = [];
  let nonce: string | undefined;
  const mirror = createMirror({
    store: createMirrorStore(pool),
    logger,
    signal: new AbortController().signal,
    isAllowedGuild: () => true,
    requestMembers: (_, __, asked) => void (nonce = asked),
    lost: () => undefined,
    arrived: (guildId, arrivals) => void caused.push(part.members.arrived(guildId, arrivals)),
    left: (guildId, departure) => void caused.push(part.members.left(guildId, departure)),
  });
  open.push({ mirror, greeter });
  const send: Bot['send'] = async (type, data) => {
    mirror.dispatch(type, data, 0);
    await mirror.idle();
    await Promise.all(caused.splice(0));
    // The greeter waits with a timer of no delay, which was set before this one.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await greeter.idle();
    clock += GREETING_INTERVAL_MS;
  };
  const sync: Bot['sync'] = async (members) => {
    await send('GUILD_CREATE', {
      id: GUILD,
      name: 'The *Server*',
      owner_id: OWNER,
      joined_at: '2026-01-01T00:00:00.000Z',
      roles: [role(GUILD, 0, TALK), role(MODS, 3, 0n), role(BOT_ROLE, 10, TALK)],
      channels: [{ id: CHANNEL, type: 0 }],
    });
    await send('GUILD_MEMBERS_CHUNK', {
      guild_id: GUILD,
      members,
      chunk_index: 0,
      chunk_count: 1,
      nonce,
    });
  };
  return { part, send, sync };
}

const role = (roleId: string, position: number, permissions: bigint) => ({
  id: roleId,
  name: 'r',
  position,
  permissions: String(permissions),
  managed: false,
});
const member = (userId: string, { ago = 0, pending = false, isBot = false, roles = [] as string[] } = {}) => ({
  guild_id: GUILD,
  user: { id: userId, username: 'a_na', ...(isBot && { bot: true }), ...NAMES },
  nick: NAMES.nick,
  roles,
  pending,
  joined_at: new Date(clock - ago).toISOString(),
});
const gone = (userId: string, username = 'a_na') => ({
  guild_id: GUILD,
  user: { id: userId, username, ...NAMES },
});
const present = () => [
  member(OWNER, { ago: 1000 * HOUR }),
  member(BOT, { ago: 1000 * HOUR, roles: [BOT_ROLE] }),
  member(STAFF, { ago: 1000 * HOUR, roles: [MODS] }),
];

/** What the screen and its parts do, and what they answer with. */
function use(staffMember = owner) {
  const replies: ReplySpec[] = [];
  const modals: ModalSpec[] = [];
  const base = {
    guildId: GUILD,
    channelId: CHANNEL,
    requestId: id(999),
    actor: staffMember.actor,
    interaction: staffMember.interaction,
    locales: { member: 'en' as const, guild: 'en' as const },
    reply: async (spec: ReplySpec) => void replies.push(spec),
    update: async (spec: MessageSpec) => void replies.push(spec),
    showModal: async (spec: ModalSpec) => void modals.push(spec),
  };
  const part = bot.part as BotPart;
  const revision = async () =>
    String(
      (
        await configuration.readSettings({
          guildId: GUILD,
          moduleId: 'welcome',
        })
      ).revision,
    );
  return {
    replies,
    modals,
    last: () => replies.at(-1),
    open: () =>
      part.commands?.['welcome.settings']?.({
        ...base,
        options: {},
      } as unknown as CommandContext),
    press: async (action: string, values: string[] = [], shortId?: string) =>
      part.components?.[action]?.({
        ...base,
        shortId: shortId ?? (await revision()),
        values,
        messageId: id(998),
      } as unknown as ComponentContext),
    submit: async (action: string, text: string, shortId?: string) =>
      part.modals?.[action]?.({
        ...base,
        shortId: shortId ?? (await revision()),
        fields: { text },
      } as unknown as ModalContext),
  };
}
const settings = async () => (await configuration.readSettings({ guildId: GUILD, moduleId: 'welcome' })).value;
const key = (reasonKey: string) => ({ key: reasonKey });

async function setUp() {
  const screen = use();
  await screen.press('welcome-channel', [CHANNEL]);
  await screen.submit('welcome-text', 'Hi {member}, welcome to {server}!');
  await screen.press('farewell-channel', [CHANNEL]);
  await screen.submit('farewell-text', '{username} left; {count} remain');
}

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  const pool = database.pool('empirebot_bot');
  authorizer = createAuthorizer({
    pool,
    manifests,
    requireTwoFactor: false,
    botUserId: () => BOT,
    logger,
  });
  configuration = createConfigurationService({
    pool,
    authorize: authorizer.authorize,
    manifests,
    logger,
  });
});

afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

beforeEach(async () => {
  for (const { mirror, greeter } of open.splice(0)) {
    await mirror.stop();
    await greeter.stop();
  }
  for (const table of [
    'member_role',
    'member',
    'guild_role',
    'guild_channel',
    'guild_setting',
    'guild_module',
    'permission_grant',
    'member_block',
  ]) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  [posts, clock] = [[], Date.now()];
  channels = [{ channelId: CHANNEL, overwrites: [] }];
  bot = start();
  await bot.sync(present());
  await configuration.setModuleEnabled({
    guildId: GUILD,
    moduleId: 'welcome',
    enabled: true,
    staff: owner,
  });
});

describe('welcome and farewell', () => {
  it('welcomes after screening with a mention, and says goodbye with the account name alone', async () => {
    await setUp();

    await bot.send('GUILD_MEMBER_ADD', member(ANA, { pending: true }));
    await bot.send('GUILD_MEMBER_ADD', member(BIA, { isBot: true }));
    expect(posts).toEqual([]);
    await bot.send('GUILD_MEMBER_UPDATE', member(ANA));
    await bot.send('GUILD_MEMBER_REMOVE', gone(ANA));
    // Someone the mirror never had, and a second event for one who left.
    await bot.send('GUILD_MEMBER_REMOVE', gone(CAIO));
    await bot.send('GUILD_MEMBER_REMOVE', gone(ANA));

    expect(posts).toEqual([
      { content: `Hi <@${ANA}>, welcome to The \\*Server\\*!`, users: [ANA] },
      { content: 'a\\_na left; 4 remain', users: [] },
    ]);
  });

  it('greets nobody who was already there when their screening is only now learned', async () => {
    await setUp();
    const members = [...present(), member(ANA)];
    // Who joined long ago, and ended the screening while nobody was looking.
    const long = member(CAIO, { ago: 25 * HOUR });
    await bot.send('GUILD_MEMBER_ADD', members.at(-1));
    await bot.send('GUILD_MEMBER_ADD', { ...long, pending: true });
    posts.length = 0;
    await query('UPDATE empirebot.member SET pending = NULL WHERE user_id <> $1', [CAIO]);

    // As after a restart: the list is read once per connection, with the join dates Discord keeps.
    await start().sync([...members, long, member(BIA)]);

    expect(posts.map(({ users }) => users)).toEqual([[BIA]]);
  });

  it('refuses a modal opened before someone else wrote the text', async () => {
    const screen = use();
    await screen.press('welcome-channel', [CHANNEL]);
    await screen.press('welcome-write');
    const opened = screen.modals[0]?.shortId;
    await use().submit('welcome-text', 'Theirs');
    await screen.submit('welcome-text', 'Mine', opened);

    expect(screen.last()).toEqual(key('errors.stale_revision'));
    expect(await settings()).toMatchObject({ welcomeText: 'Theirs' });
  });

  it('writes a text only for a chosen channel, and keeps it when the channel is taken away', async () => {
    const screen = use();
    await screen.submit('welcome-text', 'Hi');
    expect(screen.last()).toEqual(key('welcome.settings.errors.channelFirst'));
    await screen.press('welcome-write');
    expect(screen.last()).toEqual(key('welcome.settings.errors.channelFirst'));
    expect([screen.modals, (await settings())['welcomeText']]).toEqual([[], null]);

    await screen.press('welcome-channel', [CHANNEL]);
    await screen.submit('welcome-text', 'Theirs');
    await screen.press('welcome-channel', []);
    await screen.press('welcome-write');
    expect(screen.modals.at(-1)?.values).toEqual({ text: 'Theirs' });
  });

  it('tells staff which channel and which text changed', async () => {
    await setUp();
    const lines: { key: string; params?: Readonly<Record<string, string | number>> }[] = [];
    const alerts = createAlertService({
      pool: database.pool('empirebot_bot'),
      authorize: authorizer.authorize,
      manifests,
      logger,
      threshold: 100,
      windowMinutes: 10,
      sender: { send: async (_, __, sent) => void lines.push(...sent) },
    });
    // What the earlier changes left waiting would close the window.
    await query('DELETE FROM empirebot.change_notice');

    const screen = use();
    for (const greeting of ['welcome', 'farewell']) {
      await screen.submit(`${greeting}-text`, '');
      await screen.press(`${greeting}-channel`, []);
    }
    await alerts.deliver();

    const announced = lines.flatMap(({ key: line, params }) =>
      line === 'core.alerts.setting' ? String(params?.['keys']).split(', ') : [],
    );
    expect([...new Set(announced)].sort()).toEqual([
      'farewellChannelId',
      'farewellText',
      'welcomeChannelId',
      'welcomeText',
    ]);
  });

  it('neither welcomes nor names who is blocked from the bot, until the block ends', async () => {
    await setUp();
    await query(
      `INSERT INTO empirebot.member_block (guild_id, user_id, reason, expires_at)
       VALUES ($1, $2, 'r', NULL), ($1, $3, 'r', now() - interval '1 minute')`,
      [GUILD, ANA, BIA],
    );

    for (const userId of [ANA, BIA]) await bot.send('GUILD_MEMBER_ADD', member(userId));
    await bot.send('GUILD_MEMBER_REMOVE', gone(ANA, 'blocked'));
    await bot.send('GUILD_MEMBER_REMOVE', gone(BIA, 'free'));

    expect(posts).toEqual([
      expect.objectContaining({ users: [BIA] }),
      { content: expect.stringMatching(/^free left/), users: [] },
    ]);
  });

  it('posts nothing while the module is off', async () => {
    await setUp();
    await configuration.setModuleEnabled({
      guildId: GUILD,
      moduleId: 'welcome',
      enabled: false,
      staff: owner,
    });

    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    await bot.send('GUILD_MEMBER_REMOVE', gone(ANA));

    expect(posts).toEqual([]);
  });

  it('takes a channel or a text only from who can write there, and no masked link', async () => {
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, 'welcome.configure', 'allow')`,
      [GUILD, MODS],
    );
    const screen = use(staff);
    channels = [
      {
        channelId: CHANNEL,
        // An announcement channel: everyone reads, the bot writes.
        overwrites: [
          { id: GUILD, type: 'role', allow: '0', deny: String(1n << 11n) },
          { id: BOT, type: 'member', allow: String(TALK), deny: '0' },
        ],
      },
    ];

    await screen.press('welcome-channel', [CHANNEL]);
    expect(screen.last()).toEqual(key('welcome.settings.errors.actorChannel'));
    await use().press('welcome-channel', [CHANNEL]);
    await screen.submit('welcome-text', 'Read the rules');
    expect(screen.last()).toEqual(key('welcome.settings.errors.actorChannel'));
    await use().submit('welcome-text', '[rules](https://example.com)');
    expect(await settings()).toMatchObject({
      welcomeChannelId: CHANNEL,
      welcomeText: null,
    });

    // Taking a text or the channel away asks for no right in it; a click on an old screen changes nothing.
    await screen.submit('welcome-text', '');
    expect(screen.last()).toMatchObject({ key: 'welcome.settings.screen' });
    await screen.press('welcome-channel', [], '0');
    expect(screen.last()).toEqual(key('errors.stale_revision'));
    await screen.press('welcome-channel', []);
    expect(await settings()).toMatchObject({ welcomeChannelId: null });

    channels = [];
    await use().press('farewell-channel', [CHANNEL]);
    expect(await settings()).toMatchObject({ farewellChannelId: null });
  });

  it('shows the screen and the modal, and each text whole or not at all, in every language', async () => {
    await setUp();
    const screen = use();
    await screen.submit('welcome-text', '[x'.repeat(500));
    await screen.submit('farewell-text', '  ');
    await screen.open();
    await screen.press('welcome-write');

    expect(screen.modals).toMatchObject([{ action: 'welcome-text', values: { text: '[x'.repeat(500) } }]);
    expect(await settings()).toMatchObject({ farewellText: null });
    const current = (await settings()) as unknown as Parameters<typeof screenOf>[0]['settings'];
    const components = new Map(welcomeManifest.components.map((one) => [one.action, one]));
    const renderer = createRenderer(translator, 'welcome', (action) => components.get(action as 'welcome-write'));
    for (const locale of ['en', 'pt-BR'] as const) {
      // Two that just fit, one that fits and one that does not, and two made of signs alone.
      for (const [welcomeText, farewellText] of [
        ['a'.repeat(750), 'b'.repeat(750)],
        ['[x'.repeat(500), 'b'.repeat(1000)],
        ['*'.repeat(1000), '['.repeat(1000)],
      ] as const) {
        const view = { revision: 9, channelIds: [CHANNEL], settings: { ...current, welcomeText, farewellText } };
        const message = renderer.message(screenOf(view), { locale, gender: null }) as { content: string };
        expect(message.content.length).toBeLessThanOrEqual(2000);
      }
    }
    const view = {
      revision: 9,
      channelIds: [CHANNEL],
      settings: { ...current, farewellText: 'b'.repeat(1000) },
    };
    const { content } = renderer.message(screenOf(view), { locale: 'en', gender: null }) as { content: string };
    expect(content).toContain('\\[x'.repeat(500));
    expect(content).toContain('1000 characters');
  });
});
