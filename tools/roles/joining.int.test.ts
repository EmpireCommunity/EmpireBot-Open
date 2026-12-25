// Join roles and verification (docs/contracts/joining-roles.md): gateway dispatches into the mirror, the queue and the
// real authorize and write services, on a real PostgreSQL with the rights of bot and a fake Discord.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type {
  BotPart,
  ChannelOverwrites,
  CommandContext,
  ComponentContext,
  MessageSpec,
  ReplySpec,
} from '../../packages/contracts/src/index.js';
import { type AlertLine } from '../../packages/core/src/alerts/classify.js';
import { createAlertService } from '../../packages/core/src/alerts/service.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { MEMBER_PERMISSIONS } from '../../packages/core/src/authorization/permissions.js';
import { createConfigurationService } from '../../packages/core/src/services/configuration.js';
import { createCooldownService } from '../../packages/core/src/services/cooldown.js';
import type { Staff } from '../../packages/core/src/services/staff.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { loadMemberPending } from '../../packages/db/src/joining.js';
import { eraseMemberOfServer, exportCoreData } from '../../packages/db/src/member-data.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { createJoinQueue, type JoinQueue } from '../../packages/domain/src/roles/joins.js';
import { createRoleService, type RoleService } from '../../packages/domain/src/roles/service.js';
import { botManagesRoles, createRoleSetup, type RoleSetup, type RolesPatch } from '../../packages/domain/src/roles/setup.js';
import { createMirror, type Mirror } from '../../packages/gateway/src/mirror.js';
import { createRegistry } from '../../packages/gateway/src/registry.js';
import { createRenderer } from '../../packages/gateway/src/render.js';
import { createRouter } from '../../packages/gateway/src/router.js';
import { button, fakeDiscord, openPorts, textsOf } from '../../packages/gateway/src/testkit/discord.testkit.js';
import { createTranslator, readCatalogs, sharedCatalogDirectory } from '../../packages/i18n/src/index.js';
import {
  panelMessage,
  panelScreen,
  rolesBotPart,
  screenOf,
  verificationMessage,
} from '../../packages/modules/src/roles/bot.js';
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
const HOBBY = id(106);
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
let channelReads = 0;
let added: [string, string][];
let removed: [string, string][];
/** What Discord says the choosing member has. */
let memberRoles: Set<string>;
/** What Discord answers to an add, when not what it answers to every change. */
let addAnswer: 'refused' | undefined;
let answer: 'done' | 'refused';
let timeoutReads: number;
let told: { key: string; params?: unknown }[];
let timedOut: string | null;
let gone: boolean;
let posted: number;
let discordDown: boolean;
/** Answers in the place of the next authorization of the role service, when a test sets it. */
let refuseNext: string | undefined;
/** Runs after a panel is sent and before its id is stored. */
let whilePosting: (() => Promise<unknown>) | undefined;
let deleted: string[];
let setupChannelReads: number;
/** What Discord answers to the next removals, in order. */
let removeAnswers: ('done' | 'refused')[];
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
  chunk(members: unknown[], guildId?: string): Promise<void>;
}

// What a start of the process builds: nothing of it survives a restart but the database.
function start(): Bot {
  const pool = database.pool('empirebot_bot');
  const alerts = {
    tell: async (_: string, lines: AlertLine | readonly AlertLine[]) => {
      told.push(...[lines].flat());
      return true;
    },
  };
  const roles = createRoleService({
    authorizer: {
      authorize: async (request) => {
        const reasonKey = refuseNext;
        refuseNext = undefined;
        return reasonKey ? { allowed: false, reasonKey } : authorizer.authorize(request);
      },
    },
    configuration,
    alerts,
    logger,
    now: () => clock,
    pending: (person) => loadMemberPending(pool, person),
    botMayGive: (guildId) => botManagesRoles(pool, guildId, BOT),
    port: {
      member: async () => {
        timeoutReads += 1;
        if (gone) return null;
        return { roleIds: [...memberRoles], timedOutUntil: timedOut };
      },
      addRole: async ({ userId }, roleId) => {
        added.push([userId, roleId]);
        if ((addAnswer ?? answer) === 'done') memberRoles.add(roleId);
        return addAnswer ?? answer;
      },
      removeRole: async ({ userId }, roleId) => {
        removed.push([userId, roleId]);
        const result = removeAnswers.shift() ?? answer;
        if (result === 'done') memberRoles.delete(roleId);
        return result;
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
    channels: async () => {
      setupChannelReads += 1;
      return channels;
    },
    botUserId: () => BOT,
    post: async () => {
      if (discordDown) throw Object.assign(new Error('refused'), { code: 50013 });
      return id(900 + (posted += 1));
    },
    postPanel: async () => {
      const messageId = id(900 + (posted += 1));
      await whilePosting?.();
      return messageId;
    },
    deletePost: async (_, __, messageId) => void deleted.push(messageId),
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
  const chunk: Bot['chunk'] = (members, guildId = GUILD) =>
    send('GUILD_MEMBERS_CHUNK', { guild_id: guildId, members, chunk_index: 0, chunk_count: 1, nonce });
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
  roles: [role(GUILD, 0, TALK), role(JOIN, 1), role(VERIFIED, 2), role(HOBBY, 2), role(MODS, 3, BAN), { ...role(id(105), 4, BAN), managed: true }, role(BOT_ROLE, 10, TALK | MANAGE_ROLES)],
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
    channels: async () => {
      channelReads += 1;
      return channels;
    },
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
  [added, told, timedOut, posted, discordDown, clock] = [[], [], null, 0, false, Date.now()];
  [removed, memberRoles, addAnswer] = [[], new Set(), undefined];
  [refuseNext, whilePosting, deleted, setupChannelReads, removeAnswers, gone] = [undefined, undefined, [], 0, [], false];
  [answer, timeoutReads] = ['done', 0];
  channels = [{ channelId: CHANNEL, overwrites: [] }];
  bot = start();
  await bot.sync(everyone());
  await configuration.setModuleEnabled({ guildId: GUILD, moduleId: 'roles', enabled: true, staff: owner });
  expect(await save(bot, { joinRoleIds: [JOIN], verificationRoleId: VERIFIED })).toMatchObject({ ok: true });
  clock += 1000;
});

describe('member data', () => {
  it('shows a member the screening state stored about them', async () => {
    await bot.send('GUILD_MEMBER_ADD', member(ANA, { pending: true }));

    const sections = await exportCoreData(database.pool('empirebot_bot'), { guildId: GUILD, userId: ANA });

    expect(sections.find(({ name }) => name === 'member')?.records).toMatchObject([{ pending: true }]);
  });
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

  it('are not given to who is on the screening again when their turn comes', async () => {
    await bot.send('GUILD_MEMBER_ADD', member(ANA, { pending: true }));

    // What the queue was told before this member left and came back.
    await bot.joins.arrived(GUILD, [{ userId: ANA, joinedAt: null, kind: 'screened', pending: false, bot: false }]);
    await bot.joins.idle();
    expect(added).toEqual([]);
    await bot.send('GUILD_MEMBER_UPDATE', member(ANA));

    expect(added).toEqual([[ANA, JOIN]]);
  });

  it('wait for the screening of who returns, also when Discord does not say where they are in it', async () => {
    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    await bot.send('GUILD_MEMBER_REMOVE', { guild_id: GUILD, user: { id: ANA } });
    clock += HOUR;

    await bot.send('GUILD_MEMBER_ADD', { ...member(ANA), pending: undefined });

    expect(added).toHaveLength(1);
  });

  it('are not paused for members who were there when the screening state was first learned', async () => {
    const known = Array.from({ length: 60 }, (_, at) => member(id(1000 + at)));
    await bot.send('GUILD_MEMBER_ADD', member(ANA, { pending: true }));
    for (const { user, joined_at: joinedAt } of known) {
      const insert = 'INSERT INTO empirebot.member (guild_id, user_id, joined_at) VALUES ($1, $2, $3)';
      await query(insert, [GUILD, user.id, joinedAt]);
    }

    await start().sync(everyone(member(ANA, { pending: true }), ...known));

    expect(told).toEqual([]);
  });

  it('stop for 10 minutes after Discord refuses a call, and tell staff once', async () => {
    answer = 'refused';
    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    await bot.send('GUILD_MEMBER_ADD', member(id(21)));
    expect(await click(bot, id(21))).toEqual(no('errors.role_not_given'));
    expect([added.length, told]).toEqual([1, [{ key: 'roles.alerts.refused' }]]);
  });

  it('go on with the others when one of them was deleted, and tell staff once', async () => {
    await save(bot, { verificationRoleId: null, joinRoleIds: [JOIN, VERIFIED] });
    await bot.send('GUILD_ROLE_DELETE', { guild_id: GUILD, role_id: JOIN });
    told.length = 0;

    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    await bot.send('GUILD_MEMBER_ADD', member(id(21)));

    expect(added).toEqual([
      [ANA, VERIFIED],
      [id(21), VERIFIED],
    ]);
    expect(told).toEqual([{ key: 'roles.alerts.missing' }]);
  });

  it('make no call without Manage Roles, and tell staff once', async () => {
    await bot.send('GUILD_ROLE_UPDATE', { guild_id: GUILD, role: role(BOT_ROLE, 10, TALK) });
    told.length = 0;

    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    await bot.send('GUILD_MEMBER_ADD', member(id(21)));

    expect(await click(bot, ANA)).toEqual(no('roles.verify.noPermission'));
    expect([added, told]).toEqual([[], [{ key: 'roles.alerts.noManageRoles' }]]);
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
    timeoutReads = 0;
    expect(await click(bot, ANA)).toEqual(
      expect.objectContaining({ reasonKey: 'roles.verify.tooNew', params: { count: 7 } }),
    );
    // Too young costs no request to Discord.
    expect(timeoutReads).toBe(0);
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

  it('reads the channels once for a save that offers several roles', async () => {
    await bot.send('GUILD_MEMBER_ADD', member(STAFF));
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, 'roles.configure', 'allow')`,
      [GUILD, MODS],
    );
    const staff: Staff = { actor: { kind: 'member', userId: STAFF }, interaction: { actorRoleIds: [MODS] } };
    channelReads = 0;

    expect(await save(bot, { joinRoleIds: [JOIN, VERIFIED], verificationRoleId: null }, staff)).toMatchObject({
      ok: true,
    });
    expect(channelReads).toBe(1);
    // A later save reads them as they are then. Taking a role away reads nothing.
    await save(bot, { joinRoleIds: [JOIN] }, staff);
    expect(channelReads).toBe(1);
    expect(await save(bot, { joinRoleIds: [JOIN, VERIFIED] }, staff)).toMatchObject({ ok: true });
    expect(channelReads).toBe(2);
    await query('DELETE FROM empirebot.permission_grant');
  });

  it('warns of what is wrong, and tells staff once of a staff role below the bot', async () => {
    await save(bot, { verificationChannelId: CHANNEL });
    channels = [{ channelId: CHANNEL, overwrites: [] }, { channelId: CLOSED, overwrites: [] }];

    const view = await bot.setup.view({ guildId: GUILD, staff: owner });

    expect(view).toMatchObject({ warnings: [{ code: 'staffBelow', roleId: MODS }, { code: 'openServer' }] });
    await bot.setup.rolesChanged(GUILD);
    await bot.setup.rolesChanged(GUILD);
    const listed = { key: 'roles.alerts.staffBelowRole', params: { role: MODS } };
    expect(told).toEqual([{ key: 'roles.alerts.staffBelow' }, listed]);
  });

  it('names many staff roles below the bot in one alert, cut at 20', async () => {
    await save(bot, { verificationChannelId: CHANNEL });
    for (let at = 0; at < 22; at += 1) {
      await query(
        `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions, managed)
         VALUES ($1, $2, 's', 5, $3, false)`,
        [GUILD, id(300 + at), String(BAN)],
      );
    }
    told.length = 0;

    await bot.setup.rolesChanged(GUILD);

    expect(told).toHaveLength(22);
    expect(told.at(-1)).toEqual({ key: 'roles.alerts.staffBelowMore', params: { count: 3 } });
  });

  it('tells staff when a protection is lowered', async () => {
    await save(bot, { minAccountAgeDays: 30, verificationChannelId: CHANNEL });
    const lines: AlertLine[] = [];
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

    await save(bot, { minAccountAgeDays: 0, raidPause: false, verificationChannelId: null });
    await alerts.deliver();

    const announced = lines.flatMap(({ key, params }) =>
      key === 'core.alerts.setting' ? String(params?.['keys']).split(', ') : [],
    );
    expect(announced.sort()).toEqual(['minAccountAgeDays', 'raidPause', 'verificationChannelId']);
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

/** The commands, components and member events as the gateway calls them, and what each said. */
function part(on: Bot, userId = OWNER) {
  const said: (MessageSpec | ReplySpec)[] = [];
  const context = {
    guildId: GUILD,
    channelId: CHANNEL,
    requestId: id(7),
    actor: { kind: 'member', userId },
    interaction: { actorRoleIds: [] },
    locales: { member: 'en', guild: 'en' },
    reply: async (spec: ReplySpec) => void said.push(spec),
    update: async (spec: MessageSpec) => void said.push(spec),
    showModal: async () => undefined,
  };
  const made: BotPart = rolesBotPart(on);
  const command = async (key: string) => {
    said.length = 0;
    await made.commands?.[key]?.({ ...context, options: {}, targetId: null } as CommandContext);
    return said;
  };
  const press = async (action: string, shortId: string, values: string[] = [], messageId = id(901)) => {
    said.length = 0;
    await made.components?.[action]?.({ ...context, shortId, values, messageId } as ComponentContext);
    return said;
  };
  return { made, command, press };
}

const revision = async () => String((await configuration.readSettings({ guildId: GUILD, moduleId: 'roles' })).revision);
const keys = (said: readonly MessageSpec[]) => said.map(({ key }) => key);
/** The screen, and the refusal it says as its last line. */
const refusedWith = (said: readonly MessageSpec[]) => [...keys(said), said[0]?.lines?.at(-1)?.key];

describe('the screens', () => {
  it('set the module up, post the button and verify through it', async () => {
    const { made, command, press } = part(bot);
    expect(keys(await command('roles.settings'))).toEqual(['roles.settings.screen']);
    await press('join', await revision(), []);
    await press('join', await revision(), [JOIN]);
    await press('role', await revision(), [VERIFIED]);
    await press('channel', await revision(), [CHANNEL]);
    await press('age', await revision(), ['1']);
    await press('raid', `off-${await revision()}`);
    expect(await settings()).toMatchObject({ joinRoleIds: [JOIN], minAccountAgeDays: 1, raidPause: false });
    expect(keys(await press('age', await revision(), ['2']))).toEqual(['errors.invalid_input']);
    const [stale, ...more] = await press('join', '0', [JOIN]);
    expect([stale?.key, (stale as MessageSpec).lines?.at(-1)?.key, more]).toEqual([
      'roles.settings.screen',
      'errors.stale_revision',
      [],
    ]);
    expect(keys(await press('post', await revision()))).toEqual(['roles.settings.screen']);
    expect(keys(await press('back', 'back'))).toEqual(['roles.settings.screen']);

    await made.members?.arrived?.(GUILD, [
      {
        userId: ANA,
        joinedAt: null,
        kind: 'screened',
        pending: false,
        bot: false,
      },
    ]);
    await made.members?.rolesChanged?.(GUILD);
    await made.members?.stop?.();
    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    const hers = part(bot, ANA);
    const messageId = (await settings())['verificationMessageId'] as string;
    expect(keys(await hers.press('verify', 'v', [], messageId))).toEqual(['roles.verify.done']);
    expect(keys(await hers.press('verify', 'v', [], id(999)))).toEqual(['errors.role_not_offered']);
    expect(keys(await hers.command('roles.verify'))).toEqual(['roles.verify.done']);
    timedOut = new Date(clock + HOUR).toISOString();
    expect(keys(await hers.command('roles.verify'))).toEqual(['roles.verify.timedOut']);
  });

  it('say why they cannot post', async () => {
    const { press } = part(bot);
    const notConfigured = refusedWith(await press('post', await revision()));
    expect(notConfigured).toEqual(['roles.settings.screen', 'roles.settings.errors.notConfigured']);
    await press('channel', await revision(), [CHANNEL]);
    discordDown = true;

    const postFailed = refusedWith(await press('post', await revision()));
    expect(postFailed).toEqual(['roles.settings.screen', 'roles.settings.errors.postFailed']);
  });

  it('ask before a role that members already hold is offered, and take only the yes of who asked', async () => {
    await bot.send('GUILD_MEMBER_ADD', member(ANA, { roles: [MODS] }));
    await query('UPDATE empirebot.guild_role SET permissions = 0 WHERE role_id = $1', [MODS]);
    const { press } = part(bot);
    const [asked] = await press('join', await revision(), [MODS]);
    expect(asked).toMatchObject({ key: 'errors.confirm_role_settings', params: { holders: 1, hidden: 0 } });
    const token = asked?.buttons?.[0]?.shortId ?? '';

    expect(keys(await part(bot, ANA).press('confirm', token))).toEqual(['errors.stale_revision']);
    expect(keys(await press('confirm', token))).toEqual(['roles.settings.screen']);
    expect(await settings()).toMatchObject({ joinRoleIds: [MODS] });
    expect(keys(await press('confirm', token))).toEqual(['errors.stale_revision']);
  });

  it('show nothing to who may not set it up', async () => {
    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    const { command, press } = part(bot, ANA);

    expect((await command('roles.settings'))[0]?.key).toMatch(/^errors\./);
    expect((await press('back', 'back'))[0]?.key).toMatch(/^errors\./);
    expect((await press('post', '1')).at(-1)?.key).toMatch(/^errors\./);
    expect(await settings()).toMatchObject({ verificationMessageId: null });
  });

  it('do not show what was deleted as chosen, and warn of what the bot lacks', async () => {
    await save(bot, { verificationChannelId: CHANNEL });
    await bot.send('GUILD_ROLE_UPDATE', { guild_id: GUILD, role: role(BOT_ROLE, 1, TALK) });
    await bot.send('GUILD_ROLE_DELETE', { guild_id: GUILD, role_id: VERIFIED });
    channels = [];

    const [screen] = await part(bot).command('roles.settings');

    expect(screen?.selects?.[1]).toMatchObject({ selected: [] });
    expect(screen?.lines?.map(({ key }) => key)).toEqual(
      expect.arrayContaining(['roles.settings.warnings.noManageRoles', 'roles.settings.warnings.noChannel']),
    );
  });
});

describe('the click limit', () => {
  it('lets a member press a panel or verification button once in 2 seconds, reading nothing for the second', async () => {
    const discord = fakeDiscord();
    const ports = openPorts();
    const cooldowns = createCooldownService({ pool: database.pool('empirebot_bot'), now: () => clock });
    ports.checkCooldown.mockImplementation(cooldowns.check);
    const translator = createTranslator(readCatalogs([sharedCatalogDirectory]));
    const router = createRouter({
      registry: createRegistry([{ manifest: rolesManifest, bot: rolesBotPart(bot) }], translator),
      translator,
      ports,
      logger,
      isAllowedGuild: () => true,
      leaveGuild: async () => undefined,
    });
    const press = () => router.handle(discord.build(button('roles:v1:verify:v')));

    await press();
    await press();

    expect([ports.isBlocked.mock.calls.length, ports.authorize.mock.calls.length]).toEqual([1, 1]);
    expect(textsOf(discord.calls).at(-1)).toContain('2');
    await router.handle(discord.build(button('roles:v1:choose:p1-1')));
    expect(ports.authorize.mock.calls.length).toBe(1);
    clock += 2000;
    await press();
    expect(ports.authorize.mock.calls.length).toBe(2);
  });
});

describe('panels', () => {
  const panel = { id: 'p1', channelId: CHANNEL, roleIds: [JOIN, HOBBY], menu: false, exclusive: true };
  const posted_ = async (change: Partial<typeof panel> = {}) => {
    expect(await save(bot, { panels: [{ ...panel, ...change }] })).toMatchObject({ ok: true });
    expect(await bot.setup.post({ guildId: GUILD, staff: owner, panelId: 'p1' })).toMatchObject({ ok: true });
    return messageOf('p1');
  };
  const messageOf = async (panelId: string) =>
    ((await settings())['postedPanels'] as Record<string, { messageId: string }>)[panelId]?.messageId as string;
  // The click always says the member had nothing: a snapshot older than their last choice.
  const choose = (on: Bot, roleId: string, messageId?: string, userId = ANA) =>
    on.roles.choose({
      guildId: GUILD,
      userId,
      channelId: CHANNEL,
      interaction: { actorRoleIds: [] },
      panelId: 'p1',
      roleId,
      ...(messageId !== undefined && { messageId }),
    });

  beforeEach(async () => {
    // A test that leaves a deny behind would refuse the roles of the next.
    await query('DELETE FROM empirebot.permission_grant');
    await bot.send('GUILD_MEMBER_ADD', member(ANA));
    // Without the join role that came with it.
    added.length = 0;
    memberRoles.clear();
  });

  it('gives, replaces and takes off what a member chooses, also after a restart', async () => {
    const message = await posted_();

    expect(await choose(bot, JOIN, message)).toEqual({ ok: true, change: 'added' });
    const again = start();
    await again.sync(everyone(member(ANA)));
    added.length = 0;
    expect(await choose(again, HOBBY, message)).toEqual({ ok: true, change: 'added' });
    expect([removed, added]).toEqual([[[ANA, JOIN]], [[ANA, HOBBY]]]);
    expect(await choose(again, HOBBY, message)).toEqual({ ok: true, change: 'removed' });
    expect(removed.at(-1)).toEqual([ANA, HOBBY]);
  });

  it('answers nothing that is not offered as the settings stand, and nobody on the screening', async () => {
    const message = await posted_();
    await bot.send('GUILD_MEMBER_ADD', member(id(30), { pending: true }));
    added.length = 0;

    expect(await choose(bot, JOIN, id(999))).toEqual(no('errors.role_not_offered'));
    expect(await choose(bot, MODS, message)).toEqual(no('errors.role_not_offered'));
    expect(await choose(bot, JOIN, message, id(30))).toEqual(no('roles.pick.pending'));
    const elsewhere = { guildId: id(2), userId: ANA, channelId: CHANNEL, interaction: { actorRoleIds: [] } };
    expect(await bot.roles.choose({ ...elsewhere, panelId: 'p1', roleId: JOIN, messageId: message })).toMatchObject({
      ok: false,
    });
    // Taken out of the panel, then the panel gone: the old message stays in Discord.
    await save(bot, { panels: [{ ...panel, roleIds: [JOIN] }] });
    expect(await choose(bot, HOBBY, message)).toEqual(no('errors.role_not_offered'));
    await save(bot, { panels: [] });
    expect(await choose(bot, JOIN, message)).toEqual(no('errors.role_not_offered'));
    expect(added).toEqual([]);
  });

  it('refuses a role that turned unsafe and tells staff, taking nothing off for it', async () => {
    const message = await posted_();
    await query('UPDATE empirebot.guild_role SET permissions = $1 WHERE role_id = $2', [String(BAN), HOBBY]);

    memberRoles.add(JOIN);
    expect(await choose(bot, HOBBY, message)).toEqual(no('errors.role_permissions'));
    expect([removed, added]).toEqual([[], []]);
    expect(told).toEqual([{ key: 'roles.alerts.unsafe', params: { role: HOBBY } }]);
  });

  it('adds nothing when a removal is refused, and takes one choice of a member at a time', async () => {
    const message = await posted_();
    const both = await Promise.all([choose(bot, JOIN, message), choose(bot, HOBBY, message)]);
    expect(both.filter(({ ok }) => ok)).toHaveLength(1);
    expect(both).toContainEqual({ ok: false, reasonKey: 'roles.pick.inProgress' });
    added.length = 0;
    removed.length = 0;

    memberRoles = new Set([JOIN]);
    answer = 'refused';
    expect(await choose(bot, HOBBY, message)).toEqual(no('errors.role_not_given'));
    expect([removed, added]).toEqual([[[ANA, JOIN]], []]);
  });

  it('tells who switched and got nothing that the other role is gone', async () => {
    const message = await posted_();
    memberRoles.add(JOIN);
    addAnswer = 'refused';

    expect(await choose(bot, HOBBY, message)).toEqual(no('roles.pick.lostOther'));
    expect(removed).toEqual([[ANA, JOIN]]);
  });

  it('asks which panel when /roles pick has more than one', async () => {
    await posted_();
    await save(bot, { panels: [panel, { ...panel, id: 'p2', roleIds: [HOBBY], exclusive: false }] });
    expect(await bot.setup.post({ guildId: GUILD, staff: owner, panelId: 'p2' })).toMatchObject({ ok: true });
    const hers = part(bot, ANA);

    const [asked] = await hers.command('roles.pick');
    expect([asked?.key, asked?.selects?.[0]?.action]).toEqual(['roles.pick.which', 'pick']);
    const [own] = await hers.press('pick', 'p', ['p2']);
    expect(own?.selects?.[0]).toMatchObject({ action: 'mine', shortId: 'p2' });
    expect(keys(await hers.press('pick', 'p', ['gone']))).toEqual(['errors.role_not_offered']);
  });

  it('takes a channel only from who can write there, and no eleventh panel', async () => {
    channels = [];
    expect(await save(bot, { panels: [panel] })).toEqual(no('roles.settings.errors.botChannel'));

    const empty = { ...panel, channelId: null, roleIds: [] };
    await save(bot, { panels: Array.from({ length: 10 }, (_, at) => ({ ...empty, id: `p${at}` })) });
    const refused = refusedWith(await part(bot).press('panel-new', await revision()));
    expect(refused).toEqual(['roles.settings.panel.screen', 'roles.settings.errors.panelLimit']);
  });

  it('offers with /roles pick only posted panels in channels the member sees', async () => {
    await save(bot, { panels: [panel] });
    const hers = part(bot, ANA);
    expect(keys(await hers.command('roles.pick'))).toEqual(['roles.pick.none']);
    expect(await choose(bot, JOIN)).toEqual(no('errors.role_not_offered'));

    const message = await posted_();
    channels = [{ channelId: CHANNEL, overwrites: [{ id: GUILD, type: 'role', allow: '0', deny: String(VIEW) }] }];
    expect(keys(await hers.command('roles.pick'))).toEqual(['roles.pick.none']);
    expect(keys(await hers.press('mine', 'p1', [JOIN]))).toEqual(['errors.role_not_offered']);
    expect(added).toEqual([]);
    // An older message is not drawn again with what the panel offers now.
    channels = [{ channelId: CHANNEL, overwrites: [] }];
    expect(keys(await hers.press('chosen', 'p1', [JOIN], id(999)))).toEqual(['errors.role_not_offered']);
    expect(message).not.toBe(id(999));
  });

  it('offers no role that is unsafe, restricts or verifies', async () => {
    const offer_ = (roleId: string) => save(bot, { panels: [{ ...panel, roleIds: [roleId] }] });

    expect(await offer_(VERIFIED)).toEqual(no('roles.settings.errors.verifyInPanel'));
    expect(await offer_(MODS)).toEqual(no('errors.role_permissions'));
    const message = await posted_();
    // A deny that came after: the role is neither taken on nor offered again.
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, 'roles.assign', 'deny')`,
      [GUILD, HOBBY],
    );
    expect(await choose(bot, HOBBY, message)).toEqual(no('errors.role_restricts'));
    await save(bot, { panels: [] });
    expect(await offer_(HOBBY)).toEqual(no('errors.role_restricts'));
  });

  // A staff member who may set roles up and is not the owner; their highest role is MODS.
  const asStaff = async (): Promise<Staff> => {
    await bot.send('GUILD_MEMBER_ADD', member(STAFF));
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, 'roles.configure', 'allow')`,
      [GUILD, MODS],
    );
    return { actor: { kind: 'member', userId: STAFF }, interaction: { actorRoleIds: [MODS] } };
  };
  const STAFFROOM = id(502);
  const roleUpdate = (roleId: string, position: number, permissions = 0n) =>
    bot.send('GUILD_ROLE_UPDATE', { guild_id: GUILD, role: role(roleId, position, permissions) });
  const owned = { id: 'p1', channelId: STAFFROOM, roleIds: [HOBBY], menu: false, exclusive: false };
  // The owner's panel offers a role above the staff member.
  const ownerPanel = async () => {
    channels = [{ channelId: CHANNEL, overwrites: [] }, { channelId: STAFFROOM, overwrites: [] }];
    await roleUpdate(HOBBY, 4);
    expect(await save(bot, { panels: [owned] })).toMatchObject({ ok: true });
    return asStaff();
  };

  it('asks for every role again when a panel moves to another channel', async () => {
    const staff = await ownerPanel();

    const moved = await save(bot, { panels: [{ ...owned, channelId: CHANNEL }] }, staff);

    expect(moved).toEqual(no('errors.role_above_you'));
    expect((await settings())['panels']).toEqual([owned]);
    // A panel that keeps its place is not asked about again, nor is one that loses its channel.
    const own = { ...owned, id: 'p2', channelId: CHANNEL, roleIds: [JOIN] };
    expect(await save(bot, { panels: [owned, own] }, staff)).toMatchObject({ ok: true });
    expect(await save(bot, { panels: [{ ...owned, channelId: null }, own] }, staff)).toMatchObject({ ok: true });
    // Back from no channel is a move too.
    expect(await save(bot, { panels: [owned, own] }, staff)).toEqual(no('errors.role_above_you'));
  });

  it('asks for a role that another panel offers when a panel takes it', async () => {
    const staff = await ownerPanel();
    const own = { ...owned, id: 'p2', channelId: CHANNEL, roleIds: [JOIN] };
    expect(await save(bot, { panels: [owned, own] }, staff)).toMatchObject({ ok: true });

    const taken = await save(bot, { panels: [owned, { ...own, roleIds: [JOIN, HOBBY] }] }, staff);

    expect(taken).toEqual(no('errors.role_above_you'));
    expect((await settings())['panels']).toEqual([owned, own]);
  });

  it('takes a panel from a staff member only with a channel they see and can write in', async () => {
    const staff = await asStaff();
    const offering = { ...panel, roleIds: [JOIN] };
    await roleUpdate(HOBBY, 4);
    expect(await save(bot, { panels: [{ ...offering, roleIds: [HOBBY] }] }, staff)).toEqual(no('errors.role_above_you'));
    const botTalks = { id: BOT, type: 'member' as const, allow: String(TALK), deny: '0' };
    for (const deny of [VIEW, TALK - VIEW]) {
      channels = [{ channelId: CHANNEL, overwrites: [{ id: GUILD, type: 'role', allow: '0', deny: String(deny) }, botTalks] }];
      expect(await save(bot, { panels: [offering] }, staff)).toEqual(no('roles.settings.errors.actorChannel'));
    }
  });

  it('refuses at save a role that carries what @everyone lacks, and names it', async () => {
    const ATTACH = 1n << 15n;
    const EMBED = 1n << 14n;
    await roleUpdate(HOBBY, 2, ATTACH | EMBED);

    expect(await save(bot, { panels: [panel] })).toEqual({
      ok: false,
      reasonKey: 'roles.settings.errors.panelPermission',
      params: { role: HOBBY, permissions: 'EmbedLinks,AttachFiles' },
    });
    await save(bot, { panels: [{ ...panel, roleIds: [JOIN] }] });
    const said = await part(bot).press('panel-roles', `p1-${await revision()}`, [JOIN, HOBBY]);
    expect((said[0] as MessageSpec).lines?.slice(-3).map(({ key }) => key)).toEqual([
      'roles.settings.errors.panelPermission',
      'roles.permission.EmbedLinks',
      'roles.permission.AttachFiles',
    ]);
    const translator = createTranslator(readCatalogs([sharedCatalogDirectory]), (key) => {
      throw new Error(`missing ${key}`);
    });
    for (const locale of ['en', 'pt-BR']) {
      for (const name of Object.keys(MEMBER_PERMISSIONS)) translator.translate(locale, `roles.permission.${name}`);
    }
  });

  it('offers what was posted, not what was saved since', async () => {
    const message = await posted_({ roleIds: [JOIN], menu: true, exclusive: false });
    await save(bot, { panels: [{ ...panel, menu: false }] });
    const hers = part(bot, ANA);

    expect(await choose(bot, HOBBY, message)).toEqual(no('errors.role_not_offered'));
    const [own] = await hers.command('roles.pick');
    expect(own?.selects?.[0]).toMatchObject({ options: [{ value: JOIN }] });
    // Drawn again as it was posted: the same menu, the same list, any number.
    memberRoles.add(HOBBY);
    const [redrawn] = await hers.press('chosen', 'p1', [JOIN], message);
    expect(redrawn).toMatchObject({ key: 'roles.panel.any', selects: [{ options: [{ value: JOIN }] }] });
    // Exclusive was not posted: nothing else is taken off.
    expect(removed).toEqual([]);
    const lines = async () =>
      (await part(bot).press('panel-list', await revision(), ['p1']))[0] as MessageSpec;
    expect((await lines()).lines?.[0]?.key).toBe('roles.settings.panel.changed');
    expect((await lines()).selects?.[0]).toMatchObject({ options: [{ labelKey: 'roles.settings.panel.optionChanged' }] });

    expect(await bot.setup.post({ guildId: GUILD, staff: owner, panelId: 'p1' })).toMatchObject({ ok: true });
    expect((await lines()).lines?.[0]?.key).toBe('roles.settings.panel.posted');
    memberRoles.clear();
    expect(await choose(bot, HOBBY, await messageOf('p1'))).toEqual({ ok: true, change: 'added' });
  });

  it('stops a member at 10 role changes in 5 minutes, without telling staff', async () => {
    const message = await posted_({ exclusive: false });
    for (let change = 0; change < 10; change += 1) {
      expect(await choose(bot, JOIN, message)).toMatchObject({ ok: true });
    }
    [added.length, removed.length, timeoutReads, told.length] = [0, 0, 0, 0];

    expect(await choose(bot, JOIN, message)).toEqual(no('roles.pick.limit'));
    expect(await click(bot, ANA)).toEqual(no('roles.verify.limit'));
    for (const action of ['chosen', 'mine']) {
      setupChannelReads = 0;
      expect(keys(await part(bot, ANA).press(action, 'p1', [JOIN], message))).toEqual(['roles.pick.limit']);
      expect(setupChannelReads).toBe(0);
    }
    expect([added, removed, told, timeoutReads]).toEqual([[], [], [], 0]);
    clock += 5 * 60_000;
    expect(await choose(bot, JOIN, message)).toMatchObject({ ok: true });
  });

  it('answers a refused menu choice to the member only, leaving the posted message', async () => {
    const message = await posted_({ menu: true });
    timedOut = new Date(clock + HOUR).toISOString();
    const hers = part(bot, ANA);

    const said = await hers.press('chosen', 'p1', [HOBBY], message);

    expect(keys(said)).toEqual(['roles.pick.timedOut']);
    expect(said[0]?.selects?.[0]).toMatchObject({ action: 'mine', shortId: 'p1' });
    expect(added).toEqual([]);
  });

  it('draws the posted menu again without reading the channels', async () => {
    const message = await posted_({ menu: true });
    setupChannelReads = 0;

    const said = await part(bot, ANA).press('chosen', 'p1', [HOBBY], message);

    expect(keys(said)).toEqual(['roles.panel.one', 'roles.pick.added']);
    expect(setupChannelReads).toBe(0);
  });

  it('stores a panel posted while other settings were saved, and takes back one that changed', async () => {
    expect(await save(bot, { panels: [panel] })).toMatchObject({ ok: true });
    const post = () => bot.setup.post({ guildId: GUILD, staff: owner, panelId: 'p1' });
    whilePosting = () => save(bot, { raidPause: false });

    expect(await post()).toMatchObject({ ok: true });
    expect(await choose(bot, JOIN, await messageOf('p1'))).toMatchObject({ ok: true });
    expect(deleted).toEqual([]);

    whilePosting = () => save(bot, { panels: [{ ...panel, roleIds: [JOIN] }] });
    expect(await post()).toEqual(no('errors.stale_revision'));
    expect(deleted).toEqual([id(900 + posted)]);
  });

  it('takes nothing off before every change of a switch is allowed', async () => {
    const THIRD = id(107);
    await bot.send('GUILD_ROLE_CREATE', { guild_id: GUILD, role: role(THIRD, 2) });
    const message = await posted_({ roleIds: [JOIN, HOBBY, THIRD] });
    memberRoles = new Set([JOIN, HOBBY]);
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, 'roles.assign', 'deny')`,
      [GUILD, HOBBY],
    );

    // The second to be taken off restricts them: the first stays.
    expect(await choose(bot, THIRD, message)).toEqual(no('errors.role_restricts'));
    expect([removed, added]).toEqual([[], []]);
  });

  it('says that a role is gone when a later step of a switch fails', async () => {
    const THIRD = id(107);
    await bot.send('GUILD_ROLE_CREATE', { guild_id: GUILD, role: role(THIRD, 2) });
    const message = await posted_({ roleIds: [JOIN, HOBBY, THIRD] });
    memberRoles = new Set([JOIN, HOBBY]);
    removeAnswers = ['done', 'refused'];

    expect(await choose(bot, THIRD, message)).toEqual(no('roles.pick.lostOther'));
    expect(added).toEqual([]);
  });

  it('keeps the refusal of a role asked before anything is taken off', async () => {
    const message = await posted_();
    memberRoles.add(JOIN);
    refuseNext = 'errors.permissions_unavailable';

    expect(await choose(bot, HOBBY, message)).toEqual(no('errors.permissions_unavailable'));
    expect([removed, added]).toEqual([[], []]);
  });

  it('refuses who is timed out or gone, without a call', async () => {
    const message = await posted_();
    timedOut = new Date(clock + HOUR).toISOString();
    expect(await choose(bot, JOIN, message)).toEqual(no('roles.pick.timedOut'));
    timedOut = null;
    gone = true;
    expect(await choose(bot, JOIN, message)).toEqual(no('errors.role_not_given'));
    expect([removed, added]).toEqual([[], []]);
  });

  it('stops answering the old message of a panel moved to another channel', async () => {
    const message = await posted_();
    channels = [{ channelId: CHANNEL, overwrites: [] }, { channelId: STAFFROOM, overwrites: [] }];
    await save(bot, { panels: [{ ...panel, channelId: STAFFROOM }] });

    expect(await choose(bot, JOIN, message)).toEqual(no('errors.role_not_offered'));
    expect((await settings())['postedPanels']).toEqual({});
  });

  it('answers no click of one server with the panel of another', async () => {
    const message = await posted_();
    const [other, theirBot, theirRole, theirChannel] = [id(2), id(200), id(201), id(600)];
    channels = [...channels, { channelId: theirChannel, overwrites: [] }];
    // A mirror of its own: one asks for the members of a second server only after a pause.
    const theirs = start();
    await theirs.send('GUILD_CREATE', {
      ...server(),
      id: other,
      roles: [role(other, 0, TALK), role(theirRole, 1), role(theirBot, 10, MANAGE_ROLES)],
      channels: [{ id: theirChannel, type: 0 }],
    });
    await theirs.chunk(
      [member(OWNER), member(BOT, { roles: [theirBot] })].map((one) => ({ ...one, guild_id: other })),
      other,
    );
    await configuration.setModuleEnabled({ guildId: other, moduleId: 'roles', enabled: true, staff: owner });
    const made = await configuration.readSettings({ guildId: other, moduleId: 'roles' });
    const patch = { panels: [{ ...panel, channelId: theirChannel, roleIds: [theirRole] }] };
    expect(await bot.setup.save({ guildId: other, staff: owner, revision: made.revision, patch })).toMatchObject({
      ok: true,
    });
    expect(await bot.setup.post({ guildId: other, staff: owner, panelId: 'p1' })).toMatchObject({ ok: true });
    const elsewhere = { guildId: other, userId: ANA, channelId: CHANNEL, interaction: { actorRoleIds: [] } };

    const clicked = await bot.roles.choose({ ...elsewhere, panelId: 'p1', roleId: theirRole, messageId: message });

    expect(clicked).toEqual(no('errors.role_not_offered'));
    expect(added).toEqual([]);
  });

  it('refuses in an exclusive switch to take off a role that came to restrict', async () => {
    const message = await posted_();
    memberRoles.add(JOIN);
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, 'roles.assign', 'deny')`,
      [GUILD, JOIN],
    );

    expect(await choose(bot, HOBBY, message)).toEqual(no('errors.role_restricts'));
    expect([removed, added]).toEqual([[], []]);
  });

  it('works through its button, its menu and /roles pick', async () => {
    const message = await posted_({ menu: true, exclusive: false });
    const hers = part(bot, ANA);

    const [redrawn, done] = await hers.press('chosen', 'p1', [HOBBY], message);
    expect([redrawn?.key, redrawn?.selects?.[0]?.action, done?.key]).toEqual([
      'roles.panel.any',
      'chosen',
      'roles.pick.added',
    ]);
    expect(keys(await hers.press('choose', `p1-${JOIN}`, [], message))).toEqual(['roles.pick.added']);
    const [own] = await hers.command('roles.pick');
    expect(own?.selects?.[0]).toMatchObject({ action: 'mine', shortId: 'p1' });
    expect(keys(await hers.press('mine', 'p1', [JOIN]))).toEqual(['roles.panel.any', 'roles.pick.removed']);
    expect([added.map(([, roleId]) => roleId), removed]).toEqual([[HOBBY, JOIN], [[ANA, JOIN]]]);
  });

  it('is set up from its screen, and only by who may', async () => {
    const staffed = part(bot);
    expect(keys(await staffed.press('panels', await revision()))).toEqual(['roles.settings.panel.none']);
    await staffed.press('panel-new', await revision());
    const [created] = (await settings())['panels'] as { id: string }[];
    const made = created?.id ?? '';
    const on = async () => `${made}-${await revision()}`;
    const unready = refusedWith(await staffed.press('panel-post', await on()));
    expect(unready).toEqual(['roles.settings.panel.screen', 'roles.settings.errors.panelNotConfigured']);
    await staffed.press('panel-menu', await on());
    await staffed.press('panel-menu', await on());
    expect(keys(await staffed.press('panel-list', await revision(), [made]))).toEqual(['roles.settings.panel.screen']);
    await staffed.press('panel-roles', await on(), [JOIN, HOBBY]);
    await staffed.press('panel-channel', await on(), [CHANNEL]);
    await staffed.press('panel-one', await on());
    expect(keys(await staffed.press('panel-post', await on()))).toEqual(['roles.settings.panel.screen']);

    expect(await settings()).toMatchObject({
      panels: [{ id: made, channelId: CHANNEL, roleIds: [JOIN, HOBBY], menu: false, exclusive: true }],
      panelRoleIds: [JOIN, HOBBY],
      postedPanels: { [made]: { messageId: expect.any(String), roleIds: [JOIN, HOBBY], exclusive: true } },
    });
    // An old screen changes nothing, and another member nothing at all.
    const stale = refusedWith(await staffed.press('panel-delete', `${made}-0`));
    expect(stale).toEqual(['roles.settings.panel.screen', 'errors.stale_revision']);
    expect((await part(bot, ANA).press('panel-delete', await on()))[0]?.key).toMatch(/^errors\./);
    expect(await settings()).toMatchObject({ panelRoleIds: [JOIN, HOBBY] });
    await staffed.press('panel-delete', await on());
    expect(await settings()).toMatchObject({ panels: [], panelRoleIds: [], postedPanels: {} });
  });

  it('fits 25 roles in one message in every language', () => {
    const many = Array.from({ length: 25 }, (_, at) => ({ roleId: id(400 + at), name: 'n'.repeat(100) }));
    const shown = { panel: { ...panel, roleIds: many.map(({ roleId }) => roleId) }, roles: many };
    const components = new Map(rolesManifest.components.map((one) => [one.action, one]));
    const translator = createTranslator(readCatalogs([sharedCatalogDirectory]), (key) => {
      throw new Error(`missing ${key}`);
    });
    const renderer = createRenderer(translator, 'roles', (action) => components.get(action as 'chosen'));

    const ids = shown.panel.roleIds;
    const panels = Array.from({ length: 10 }, (_, at) => ({ ...shown.panel, id: `p${at}`, exclusive: true }));
    const posted = { messageId: id(1), roleIds: ids, exclusive: false, menu: false };
    const view = {
      revision: 9,
      roleIds: ids,
      channelIds: [CHANNEL],
      opens: ids.map((roleId) => ({ roleId, channelId: CHANNEL })),
      warnings: ids.map((roleId) => ({ code: 'roleAbove' as const, roleId })),
      settings: { panels, postedPanels: { p0: posted } } as unknown as Parameters<typeof panelScreen>[0]['settings'],
    };
    for (const locale of ['en', 'pt-BR'] as const) {
      const screen = panelScreen(view, 'p0');
      const permissions = ['SendTTSMessages', 'UseApplicationCommands', 'SetVoiceChannelStatus'];
      const refusal = [
        { key: 'roles.settings.errors.panelPermission', params: { role: id(400) } },
        ...permissions.map((name) => ({ key: `roles.permission.${name}` })),
      ];
      for (const spec of [panelMessage(shown), { ...screen, lines: [...(screen.lines ?? []), ...refusal] }]) {
        const message = renderer.message(spec, { locale, gender: null }) as { content: string };
        expect(message.content.length).toBeLessThanOrEqual(2000);
      }
    }
  });
});
