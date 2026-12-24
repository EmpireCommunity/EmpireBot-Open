// Join roles and verification (docs/contracts/joining-roles.md): gateway dispatches into the mirror, the queue and the
// real authorize and write services, on a real PostgreSQL with the rights of bot and a fake Discord.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { ChannelOverwrites, MessageSpec } from '../../packages/contracts/src/index.js';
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
import { loadMemberPending } from '../../packages/db/src/joining.js';
import { eraseMemberOfServer } from '../../packages/db/src/member-data.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { createJoinQueue, type JoinQueue } from '../../packages/domain/src/roles/joins.js';
import { createRoleService, type RoleService } from '../../packages/domain/src/roles/service.js';
import { createRoleSetup, type RoleSetup, type RolesPatch } from '../../packages/domain/src/roles/setup.js';
import { createMirror, type Mirror } from '../../packages/gateway/src/mirror.js';
import { createRenderer } from '../../packages/gateway/src/render.js';
import { createTranslator, readCatalogs, sharedCatalogDirectory } from '../../packages/i18n/src/index.js';
import { screenOf, verificationMessage } from '../../packages/modules/src/roles/bot.js';
import { rolesManifest } from '../../packages/modules/src/roles/index.js';

const id = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const GUILD = id(1);
const OWNER = id(10);
const BOT = id(13);
const ANA = id(20);
const STAFF = id(11);
const BOT_ROLE = id(100);
const JOIN = id(101);
const VERIFIED = id(102);
const MODS = id(104);
const CHANNEL = id(500);
const CLOSED = id(501);

const VIEW = 1n << 10n;
const TALK = VIEW | (1n << 11n);
const BAN = 1n << 2n;
const MANAGE_ROLES = 1n << 28n;
const HOUR = 3_600_000;

const manifests = [coreManifest, rolesManifest];
const owner: Staff = { actor: { kind: 'member', userId: OWNER }, interaction: { actorRoleIds: [] } };
const logger = silentLogger();

let database: TestDatabase;
let authorizer: ReturnType<typeof createAuthorizer>;
let configuration: ReturnType<typeof createConfigurationService>;
let channels: readonly ChannelOverwrites[];
let added: [string, string][];
let told: { key: string; params?: unknown }[];
let timedOut: string | null;
let posted: number;
let clock: number;
const open: { mirror: Mirror; joins: JoinQueue }[] = [];

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

interface Bot {
  roles: RoleService;
  setup: RoleSetup;
  joins: JoinQueue;
  /** One dispatch, and everything it causes. */
  send(type: string, data: unknown): Promise<void>;
  /** The whole member list, as after a start. */
  sync(members: unknown[]): Promise<void>;
  /** The member list Discord answers with. */
  chunk(members: unknown[]): Promise<void>;
}

// What a start of the process builds: nothing of it survives a restart but the database.
function start(): Bot {
  const pool = database.pool('empirebot_bot');
  const alerts = {
    tell: async (_: string, line: { key: string; params?: unknown }) => {
      told.push(line);
      return true;
    },
  };
  const roles = createRoleService({
    authorizer,
    configuration,
    alerts,
    logger,
    now: () => clock,
    pending: (person) => loadMemberPending(pool, person),
    port: {
      timedOutUntil: async () => timedOut,
      addRole: async ({ userId }, roleId) => {
        added.push([userId, roleId]);
        return 'done';
      },
    },
  });
  const joins = createJoinQueue({ roles, configuration, alerts, logger, now: () => clock });
  const setup = createRoleSetup({
    pool,
    configuration,
    alerts,
    logger,
    now: () => clock,
    channels: async () => channels,
    botUserId: () => BOT,
    post: async () => id(900 + (posted += 1)),
    sensitive: ['roles.assign', 'roles.configure'],
  });
  const caused: Promise<void>[] = [];
  let nonce: string | undefined;
  const mirror = createMirror({
    store: createMirrorStore(pool),
    logger,
    signal: new AbortController().signal,
    isAllowedGuild: () => true,
    requestMembers: (_, __, asked) => void (nonce = asked),
    lost: () => undefined,
    arrived: (guildId, arrivals) => void caused.push(joins.arrived(guildId, arrivals)),
  });
  open.push({ mirror, joins });
  const send: Bot['send'] = async (type, data) => {
    mirror.dispatch(type, data, 0);
    await mirror.idle();
    await Promise.all(caused.splice(0));
    await joins.idle();
  };
  const chunk: Bot['chunk'] = (members) =>
    send('GUILD_MEMBERS_CHUNK', { guild_id: GUILD, members, chunk_index: 0, chunk_count: 1, nonce });
  const sync: Bot['sync'] = async (members) => {
    await send('GUILD_CREATE', server());
    await chunk(members);
  };
  return { roles, setup, joins, send, sync, chunk };
}

const role = (roleId: string, position: number, permissions = 0n) => ({
  id: roleId,
  name: 'r',
  position,
  permissions: String(permissions),
  managed: false,
});
const server = () => ({
  id: GUILD,
  name: 'server',
  owner_id: OWNER,
  joined_at: '2026-01-01T00:00:00.000Z',
  roles: [role(GUILD, 0, TALK), role(JOIN, 1), role(VERIFIED, 2), role(MODS, 3, BAN), role(BOT_ROLE, 10, TALK | MANAGE_ROLES)],
  channels: [{ id: CHANNEL, type: 0 }],
});
/** `ago` is how long before now the member joined. */
const member = (userId: string, { ago = 0, pending = false, roles = [] as string[] } = {}) => ({
  guild_id: GUILD,
  user: { id: userId },
  roles,
  pending,
  joined_at: new Date(clock - ago).toISOString(),
});
const present = [() => member(OWNER, { ago: 1000 * HOUR }), () => member(BOT, { ago: 1000 * HOUR, roles: [BOT_ROLE] })];
const everyone = (...more: unknown[]) => [...present.map((one) => one()), ...more];

async function save(bot: Bot, patch: RolesPatch, staff = owner) {
  const current = await configuration.readSettings({ guildId: GUILD, moduleId: 'roles' });
  return bot.setup.save({ guildId: GUILD, staff, revision: current.revision, patch });
}
const settings = async () => (await configuration.readSettings({ guildId: GUILD, moduleId: 'roles' })).value;
const click = (bot: Bot, userId: string, messageId?: string) =>
  bot.roles.verify({
    guildId: GUILD,
    userId,
    channelId: CHANNEL,
    interaction: { actorRoleIds: [] },
    ...(messageId !== undefined && { messageId }),
  });
const no = (reasonKey: string) => expect.objectContaining({ ok: false, reasonKey });

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  const pool = database.pool('empirebot_bot');
  authorizer = createAuthorizer({
    pool,
    manifests,
    requireTwoFactor: false,
    botUserId: () => BOT,
    channels: async () => channels,
    logger,
  });
  configuration = createConfigurationService({ pool, authorize: authorizer.authorize, manifests, logger });
});

afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

let bot: Bot;

beforeEach(async () => {
  await Promise.all(open.splice(0).map(async ({ mirror, joins }) => [await mirror.stop(), await joins.stop()]));
  for (const table of ['member_role', 'member', 'guild_role', 'guild_channel', 'guild_setting', 'guild_module']) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  [added, told, timedOut, posted, clock] = [[], [], null, 0, Date.now()];
  channels = [{ channelId: CHANNEL, overwrites: [] }];
  bot = start();
  await bot.sync(everyone());
  await configuration.setModuleEnabled({ guildId: GUILD, moduleId: 'roles', enabled: true, staff: owner });
  expect(await save(bot, { joinRoleIds: [JOIN], verificationRoleId: VERIFIED })).toMatchObject({ ok: true });
  clock += 1000;
});

describe('join roles', () => {
  it('wait for the screening and are given once, also across a restart', async () => {
    await bot.send('GUILD_MEMBER_ADD', member(ANA, { pending: true }));
    expect(added).toEqual([]);

    const restarted = start();
    const screened = member(ANA);
    await restarted.sync(everyone(screened));
    await restarted.send('GUILD_MEMBER_UPDATE', screened);
    await start().sync(everyone(screened));

    expect(added).toEqual([[ANA, JOIN]]);
  });

  it('reach who joins while the member list is still being read', async () => {
    const restarted = start();
    const ana = member(ANA);
    await restarted.send('GUILD_CREATE', server());
    await restarted.send('GUILD_MEMBER_ADD', ana);
    expect(added).toEqual([]);

    await restarted.chunk(everyone(ana));

    expect(added).toEqual([[ANA, JOIN]]);
  });

  it('do not come back when staff take them off, and are given again to who returns', async () => {
    const ana = member(ANA);
    await bot.send('GUILD_MEMBER_ADD', ana);
    await bot.send('GUILD_MEMBER_UPDATE', { ...ana, roles: [JOIN] });
    await bot.send('GUILD_MEMBER_UPDATE', ana);
    await bot.send('GUILD_MEMBER_ADD', ana);
    await start().sync(everyone(ana));
    expect(added).toEqual([[ANA, JOIN]]);

    await bot.send('GUILD_MEMBER_REMOVE', { guild_id: GUILD, user: { id: ANA } });
    clock += HOUR;
    await bot.send('GUILD_MEMBER_ADD', member(ANA));

    expect(added).toHaveLength(2);
  });

  it('go to a join found later only when recent and after the setting', async () => {
    clock += 48 * HOUR;
    await save(bot, { joinRoleIds: [] });
    clock += HOUR;
    await save(bot, { joinRoleIds: [JOIN] });
    const before = member(id(21), { ago: 1000 });
    clock += 30 * HOUR;
    const old = member(id(22), { ago: 25 * HOUR });
    const recent = member(id(23), { ago: 2 * HOUR });

    await start().sync(everyone(before, old, recent));

    expect(added).toEqual([[id(23), JOIN]]);
  });

  it('are given to none of 1,000 members known before the screening state was', async () => {
    const known = Array.from({ length: 1000 }, (_, at) => member(id(1000 + at), { ago: 2 * HOUR }));
    await query(
      `INSERT INTO empirebot.member (guild_id, user_id, joined_at)
       SELECT $1, "userId", "joinedAt"
         FROM jsonb_to_recordset($2::jsonb) AS m("userId" bigint, "joinedAt" timestamptz)`,
      [GUILD, JSON.stringify(known.map((one) => ({ userId: one.user.id, joinedAt: one.joined_at })))],
    );

    await start().sync(everyone(...known));

    expect(added).toEqual([]);
  });

  it('stay off after an erase, and verification still works', async () => {
    const ana = member(ANA);
    await bot.send('GUILD_MEMBER_ADD', ana);
    const pseudonym = `p:${'0'.repeat(64)}`;
    await eraseMemberOfServer(database.pool('empirebot_bot'), { guildId: GUILD, userId: ANA }, pseudonym);
    added.length = 0;

    await bot.send('GUILD_MEMBER_UPDATE', ana);

    expect(added).toEqual([]);
    expect(await click(bot, ANA)).toEqual({ ok: true });
  });

  it('pause in a raid, tell staff once and come back later', async () => {
    for (let at = 0; at < 53; at += 1) await bot.send('GUILD_MEMBER_ADD', member(id(2000 + at)));

    // The 50th completes the window: it waits into the pause like those after it.
    expect(added).toHaveLength(49);
    expect(told).toEqual([{ key: 'roles.alerts.raid' }]);

    clock += 11 * 60_000;
    await bot.send('GUILD_MEMBER_ADD', member(ANA));

    expect(added).toHaveLength(50);
  });

  it('are not paused when staff turned the pause off', async () => {
    await save(bot, { raidPause: false });

    for (let at = 0; at < 53; at += 1) await bot.send('GUILD_MEMBER_ADD', member(id(2000 + at)));

    expect([added.length, told]).toEqual([53, []]);
  });

  it('give nothing while the module is off', async () => {
    await configuration.setModuleEnabled({ guildId: GUILD, moduleId: 'roles', enabled: false, staff: owner });

    await bot.send('GUILD_MEMBER_ADD', member(ANA));

    expect(added).toEqual([]);
  });
});

describe('verification', () => {
  const postButton = async () => {
    await save(bot, { verificationChannelId: CHANNEL });
    expect(await bot.setup.post({ guildId: GUILD, staff: owner })).toEqual({ ok: true, revision: expect.any(Number) });
    return (await settings())['verificationMessageId'] as string;
  };

  beforeEach(async () => {
    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    added.length = 0;
  });

  it('accepts only the button posted last, in its server', async () => {
    const first = await postButton();
    const second = await postButton();

    expect(await click(bot, ANA, first)).toEqual(no('errors.role_not_offered'));
    expect(await click(bot, ANA, id(999))).toEqual(no('errors.role_not_offered'));
    const elsewhere = { guildId: id(2), userId: ANA, channelId: CHANNEL, interaction: { actorRoleIds: [] } };
    expect(await bot.roles.verify({ ...elsewhere, messageId: second })).toMatchObject({ ok: false });
    expect(added).toEqual([]);
    expect(await click(bot, ANA, second)).toEqual({ ok: true });
    expect(added).toEqual([[ANA, VERIFIED]]);
  });

  it('refuses who is pending, unknown, timed out or with an account too young', async () => {
    await bot.send('GUILD_MEMBER_ADD', member(id(30), { pending: true }));
    await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [GUILD, id(31)]);
    added.length = 0;

    expect(await click(bot, id(30))).toEqual(no('roles.verify.pending'));
    expect(await click(bot, id(31))).toEqual(no('roles.verify.pending'));
    timedOut = new Date(clock + HOUR).toISOString();
    expect(await click(bot, ANA)).toEqual(no('roles.verify.timedOut'));
    timedOut = null;

    await save(bot, { minAccountAgeDays: 7 });
    const made = Number((BigInt(ANA) >> 22n) + 1_420_070_400_000n);
    clock = made + 7 * 24 * HOUR - 1000;
    expect(await click(bot, ANA)).toEqual(
      expect.objectContaining({ reasonKey: 'roles.verify.tooNew', params: { count: 7 } }),
    );
    clock += 1000;
    expect(await click(bot, ANA)).toEqual({ ok: true });
    expect(added).toEqual([[ANA, VERIFIED]]);
  });

  it('changes one role at a time for a member', async () => {
    const results = await Promise.all([click(bot, ANA), click(bot, ANA)]);

    expect(results).toEqual([{ ok: true }, no('roles.verify.inProgress')]);
    expect(added).toEqual([[ANA, VERIFIED]]);
  });
});

describe('the setup', () => {
  it('takes no verification role that is a join role', async () => {
    expect(await save(bot, { verificationRoleId: JOIN })).toEqual(no('errors.invalid_input'));
  });

  it('takes no channel that the staff member or the bot cannot write in', async () => {
    channels = [
      { channelId: CHANNEL, overwrites: [] },
      { channelId: CLOSED, overwrites: [{ id: GUILD, type: 'role', allow: '0', deny: String(VIEW) }] },
    ];
    await bot.send('GUILD_MEMBER_ADD', member(STAFF));
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, 'roles.configure', 'allow')`,
      [GUILD, MODS],
    );
    const staff: Staff = { actor: { kind: 'member', userId: STAFF }, interaction: { actorRoleIds: [MODS] } };

    expect(await save(bot, { verificationChannelId: CLOSED }, staff)).toEqual(no('roles.settings.errors.botChannel'));
    channels = [
      { channelId: CLOSED, overwrites: [
        { id: GUILD, type: 'role', allow: '0', deny: String(VIEW) },
        { id: BOT, type: 'member', allow: String(TALK), deny: '0' },
      ] },
    ];
    expect(await save(bot, { verificationChannelId: CLOSED }, staff)).toEqual(no('roles.settings.errors.actorChannel'));
    await query('DELETE FROM empirebot.permission_grant');
  });

  it('warns of what is wrong, and tells staff once of a staff role below the bot', async () => {
    await save(bot, { verificationChannelId: CHANNEL });
    channels = [{ channelId: CHANNEL, overwrites: [] }, { channelId: CLOSED, overwrites: [] }];

    const view = await bot.setup.view({ guildId: GUILD, staff: owner });

    expect(view).toMatchObject({ warnings: [{ code: 'staffBelow', roleId: MODS }, { code: 'openServer' }] });
    await bot.setup.rolesChanged(GUILD);
    await bot.setup.rolesChanged(GUILD);
    expect(told).toEqual([{ key: 'roles.alerts.staffBelow', params: { role: MODS } }]);
  });

  it('fits the screen and the button in one message in every language', async () => {
    await save(bot, { verificationChannelId: CHANNEL });
    const view = await bot.setup.view({ guildId: GUILD, staff: owner });
    if (!view.ok) throw new Error(view.reasonKey);
    const many = Array.from({ length: 12 }, () => ({ roleId: JOIN, channelId: CHANNEL }));
    const full = {
      ...view,
      opens: many,
      settings: { ...view.settings, joinRoleIds: [JOIN, VERIFIED, MODS] },
      warnings: Array.from({ length: 9 }, () => ({ code: 'staffBelow' as const, roleId: MODS })),
    };
    const translator = createTranslator(readCatalogs([sharedCatalogDirectory]), (key) => {
      throw new Error(`missing ${key}`);
    });
    const components = new Map(rolesManifest.components.map((one) => [one.action, one]));
    const renderer = createRenderer(translator, 'roles', (action) => components.get(action as 'verify'));

    for (const locale of ['en', 'pt-BR']) {
      for (const spec of [screenOf(full), verificationMessage] satisfies MessageSpec[]) {
        expect(() => renderer.message(spec, { locale, gender: null })).not.toThrow();
      }
    }
  });
});
