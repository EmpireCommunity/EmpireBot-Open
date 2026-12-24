// End to end without Discord: an interaction enters the application the bot process builds, the permission check reads
// a real PostgreSQL with the rights of bot, and the mirror it reads was written from gateway dispatches. It lives here
// because it joins several packages and the testkits of two.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { composeBot } from '../../apps/bot/src/compose.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createBlockService } from '../../packages/core/src/services/blocking.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { recordStaffVerification } from '../../packages/db/src/staff-verification.js';
import { type BotApp, createBotApp } from '../../packages/gateway/src/app.js';
import {
  APPLICATION,
  cacheChannel,
  CHANNEL,
  Events,
  fakeDiscord,
  GUILD,
  labBot,
  labManifest,
  labTranslator,
  member,
  OTHER,
  ROLE,
  Secret,
  slash,
  Status,
  textsOf,
  USER,
} from '../../packages/gateway/src/testkit/discord.testkit.js';

const OWNER = '200000000000000009';
const BOT_ROLE = '300000000000000002';
const COLOR = '300000000000000003';
const CATEGORY = '100000000000000010';
const ELSEWHERE = '100000000000000011';
const THREAD = '100000000000000012';
const THREAD_ELSEWHERE = '100000000000000013';
const UNCACHED = '100000000000000014';
const BAN_MEMBERS = '4';

const translator = labTranslator();
const said = (key: string) => translator.translate('en', key);
const DONE = said('lab.done');
const DENIED = said('errors.denied');
const WRONG_CHANNEL = said('errors.channel_not_allowed');

const discord = fakeDiscord();
let database: TestDatabase;
let app: BotApp;
let authorizer: ReturnType<typeof createAuthorizer>;
let nonce = '';

const role = (id: string, position: number) => ({ id, name: 'r', position, permissions: '0', managed: false });
const channel = (id: string, type: number, parentId: string | null = null, overwrites: object[] = []) => ({
  id,
  type,
  name: 'c',
  position: 0,
  parent_id: parentId,
  permission_overwrites: overwrites,
});
const mirrored = (id: string, roles: string[] = []) => ({
  user: { id },
  roles,
  joined_at: '2026-01-02T03:04:05.000Z',
});

const dispatch = (type: string, data: unknown) => void discord.client.emit(Events.Raw, { t: type, d: data }, 0);

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

const revision = async () =>
  Number((await query('SELECT revision FROM empirebot.permission_revision'))[0]?.['revision'] ?? 0);

const arrive = (roles: object[]) =>
  dispatch('GUILD_CREATE', {
    id: GUILD,
    name: 'server',
    owner_id: OWNER,
    joined_at: '2026-01-01T00:00:00.000Z',
    roles: [role(GUILD, 0), role(BOT_ROLE, 9), ...roles],
    channels: [
      channel(CATEGORY, 4),
      channel(CHANNEL, 0, CATEGORY),
      channel(ELSEWHERE, 0, null, [{ id: COLOR, type: 0, allow: BAN_MEMBERS, deny: '0' }]),
    ],
  });

// The server arrives, the member list is asked for and applied: only then is it fresh.
async function synchronize() {
  arrive([role(ROLE, 2), role(COLOR, 1)]);
  await vi.waitFor(() => expect(nonce).not.toBe(''));
  // The mirror holds no role of USER: the interaction is what says they have one.
  const members = [mirrored(USER), mirrored(OTHER), mirrored(OWNER), mirrored(APPLICATION, [BOT_ROLE])];
  dispatch('GUILD_MEMBERS_CHUNK', { guild_id: GUILD, members, chunk_index: 0, chunk_count: 1, nonce });
  await vi.waitFor(async () =>
    expect(await query('SELECT state FROM empirebot.guild_sync')).toEqual([{ state: 'fresh' }]),
  );
}

/** What the member is answered. */
async function send(subcommand: 'echo' | 'lock', where = CHANNEL, roles = [ROLE], userId = USER) {
  const options = subcommand === 'echo' ? [{ type: 3, name: 'text', value: 'x' }] : [];
  const before = textsOf(discord.calls).length;
  discord.build({ ...slash(subcommand, options), channel: { id: where, type: 0 }, member: member(userId, roles) });
  await vi.waitFor(() => expect(textsOf(discord.calls).length).toBeGreaterThan(before), { timeout: 5000 });
  return textsOf(discord.calls).at(-1);
}

const rule = (subjectType: 'role' | 'channel', subjectId: string, effect: 'allow' | 'deny') =>
  query(
    `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, effect)
     VALUES ($1, 'lab.echo', $2, $3, $4)`,
    [GUILD, subjectType, subjectId, effect],
  );

const switchLab = (enabled: boolean) =>
  query(
    `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled) VALUES ($1, 'lab', $2)
     ON CONFLICT (guild_id, module_id) DO UPDATE SET enabled = excluded.enabled`,
    [GUILD, enabled],
  );

// The manifest gives lab.echo a cooldown; an override of 0 for @everyone lets one member send it again and again.
const cooldown = (seconds: number) =>
  query(
    `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, cooldown_seconds)
     VALUES ($1, 'lab.echo', 'role', $1, $2)`,
    [GUILD, seconds],
  );

const grant = (capability: string) =>
  query(
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, $3, 'allow')`,
    [GUILD, ROLE, capability],
  );

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  const pool = database.pool('empirebot_bot');
  const logger = silentLogger();
  authorizer = createAuthorizer({
    pool,
    // A system actor is refused unless a manifest declares its origin.
    manifests: [coreManifest, { ...labManifest, systemOrigins: { 'lab.join': ['lab.manage'] } }],
    requireTwoFactor: true,
    botUserId: () => app.botUserId(),
    logger,
  });
  const { client } = discord;
  client.login = async () => 'ok';
  Object.assign(client, { user: { id: APPLICATION } });
  app = createBotApp({
    modules: [{ manifest: labManifest, bot: labBot() }],
    translator,
    ...composeBot({
      pool,
      authorizer,
      manifests: [coreManifest, labManifest],
      logger,
      alerts: { threshold: 10, windowMinutes: 10, sender: { send: async () => undefined } },
      memberData: { pseudonymKey: new Secret('synthetic-key'.repeat(3)), tombstoneDays: 45, enqueueErase: async () => undefined },
    }),
    logger,
    token: new Secret('synthetic-token'),
    allowedGuildIds: [],
    mirror: createMirrorStore(pool),
    createClient: () => client,
  });
  await app.start();
  client.ws.shards.set(0, {
    status: Status.Ready,
    send: ({ d }: { d: { nonce: string } }) => void (nonce = d.nonce),
  } as never);
  cacheChannel(client, { id: ELSEWHERE, type: 0 });
  cacheChannel(client, { id: THREAD, type: 11, parent_id: CHANNEL });
  cacheChannel(client, { id: THREAD_ELSEWHERE, type: 11, parent_id: ELSEWHERE });
  dispatch('READY', { guilds: [{ id: GUILD }] });
  await synchronize();
  await switchLab(true);
});

afterAll(async () => {
  await app.stop();
  await authorizer.close();
  await database.drop();
});

beforeEach(async () => {
  await query('DELETE FROM empirebot.command_rule');
  await query('DELETE FROM empirebot.permission_grant');
  await cooldown(0);
});

describe('the same command, allowed and denied', () => {
  it('by role', async () => {
    expect(await send('echo', CHANNEL, [])).toBe(DONE);
    await rule('role', ROLE, 'allow');

    expect(await send('echo', CHANNEL, [ROLE])).toBe(DONE);
    expect(await send('echo', CHANNEL, [])).toBe(DENIED);
    expect(await send('echo', CHANNEL, [COLOR])).toBe(DENIED);
  });

  it.each([
    ['its channel', CHANNEL],
    ['the category above', CATEGORY],
  ])('by channel, thread included, with a deny on %s', async (_, denied) => {
    await rule('channel', denied, 'deny');

    expect(await send('echo', CHANNEL)).toBe(WRONG_CHANNEL);
    expect(await send('echo', THREAD)).toBe(WRONG_CHANNEL);
    expect(await send('echo', ELSEWHERE)).toBe(DONE);
    expect(await send('echo', THREAD_ELSEWHERE)).toBe(DONE);
    // A channel the library does not hold may be a thread of anything.
    expect(await send('echo', UNCACHED)).toBe(WRONG_CHANNEL);
  });

  it('by an allow list of channels', async () => {
    await rule('channel', CHANNEL, 'allow');

    expect(await send('echo', THREAD)).toBe(DONE);
    expect(await send('echo', THREAD_ELSEWHERE)).toBe(WRONG_CHANNEL);
  });
});

describe('a sensitive capability', () => {
  it('needs a grant and a recent two-factor verification, and its refusals are recorded with a limit', async () => {
    expect(await send('lock')).toBe(DENIED);
    await grant('lab.manage');
    expect(await send('lock')).toBe(said('errors.two_factor_required'));
    await recordStaffVerification(database.pool('empirebot_web'), USER);

    expect(await send('lock')).toBe(DONE);

    // One row for the two refusals: the second is only counted.
    const recorded = () =>
      query(
        `SELECT producer, actor_kind, actor_id, action, outcome, reason, detail
           FROM empirebot.audit_event WHERE action = 'lab.manage' AND actor_kind = 'member' ORDER BY id`,
      );
    const row = {
      producer: 'empirebot_bot',
      actor_kind: 'member',
      actor_id: USER,
      action: 'lab.manage',
      outcome: 'denied',
      reason: 'denied',
      detail: {},
    };
    await vi.waitFor(async () => expect(await recorded()).toEqual([row]));
    await authorizer.close();
    expect(await recorded()).toEqual([row, { ...row, detail: { repeats: 1 } }]);
  });
});

describe('what a role carries and where it stands', () => {
  const give = (roleId: string) =>
    authorizer.authorize({
      actor: { kind: 'system', origin: 'lab.join' },
      guildId: GUILD,
      capability: 'lab.manage',
      target: { roleId, userId: OTHER },
    });

  it('is read from the mirror, channel overwrites included', async () => {
    expect(await give(COLOR)).toEqual({ allowed: false, reasonKey: 'errors.role_permissions' });
    expect(await give(ROLE)).toEqual({ allowed: true });
    expect(await give(BOT_ROLE)).toEqual({ allowed: false, reasonKey: 'errors.role_above_bot' });

    await vi.waitFor(async () =>
      expect(
        await query(
          `SELECT actor_id, target_kind, target_id, detail FROM empirebot.audit_event WHERE actor_kind = 'system'`,
        ),
      ).toContainEqual({ actor_id: 'lab.join', target_kind: 'member', target_id: OTHER, detail: { roleId: COLOR } }),
    );
  });
});

describe('the other steps of the pipeline', () => {
  it('refuse a module the server has switched off', async () => {
    await switchLab(false);

    expect(await send('echo')).toBe(said('errors.module_disabled'));

    await switchLab(true);
  });

  it('answer a blocked member nothing at all', async () => {
    await recordStaffVerification(database.pool('empirebot_web'), OWNER);
    const blocks = createBlockService({ pool: database.pool('empirebot_bot'), authorize: authorizer.authorize });
    const staff = { actor: { kind: 'member', userId: OWNER } } as const;
    expect(await blocks.block({ guildId: GUILD, userId: USER, reason: 'spam', staff })).toEqual({ ok: true });
    const before = discord.calls.length;

    discord.build({ ...slash('echo', [{ type: 3, name: 'text', value: 'x' }]), member: member(USER, [ROLE]) });
    // The next member's reply shows the first one has been through the pipeline.
    await send('echo', CHANNEL, [ROLE], OTHER);

    expect(discord.calls.length).toBe(before + 1);
    expect(await blocks.unblock({ guildId: GUILD, userId: USER, staff })).toEqual({ ok: true });
    expect(await send('echo')).toBe(DONE);
  });

  it('let a member choose with /bot preferences the language and gender of what comes after', async () => {
    const before = textsOf(discord.calls).length;
    const options = [
      { type: 3, name: 'language', value: 'pt-BR' },
      { type: 3, name: 'gender', value: 'female' },
    ];
    const payload = slash('preferences', options);
    discord.build({ ...payload, data: { ...payload.data, name: 'bot' }, member: member(OTHER, []) });
    await vi.waitFor(() => expect(textsOf(discord.calls).length).toBeGreaterThan(before), { timeout: 5000 });

    // The confirmation is already in the new language and gender, and so is what the module says next.
    expect(textsOf(discord.calls).at(-1)).toBe(translator.translate('pt-BR', 'core.preferences.saved', {}, 'female'));
    expect(await send('echo', CHANNEL, [], OTHER)).toBe(translator.translate('pt-BR', 'lab.done'));
    await query('UPDATE empirebot.member SET locale = NULL, gender = NULL');
  });

  it('refuse a second use within the cooldown of the server', async () => {
    await query('DELETE FROM empirebot.command_rule');
    await cooldown(60);

    expect(await send('echo', CHANNEL, [], OTHER)).toBe(DONE);
    expect(await send('echo', CHANNEL, [], OTHER)).toBe(translator.translate('en', 'errors.cooldown', { seconds: 60 }));
  });
});

describe('a mirror that cannot be trusted', () => {
  it('keeps ordinary commands and refuses sensitive ones once the heartbeat is old', async () => {
    await query("UPDATE empirebot.guild_sync SET heartbeat_at = now() - interval '61 seconds'");

    expect(await send('echo')).toBe(DONE);
    expect(await send('lock', CHANNEL, [], OWNER)).toBe(said('errors.permissions_unavailable'));

    await query('UPDATE empirebot.guild_sync SET heartbeat_at = now()');
  });

  it('refuses when the database cannot be asked', async () => {
    const broken = createAuthorizer({
      pool: { query: () => Promise.reject(new Error('no database')) } as never,
      manifests: [coreManifest],
      requireTwoFactor: true,
      botUserId: () => APPLICATION,
      logger: silentLogger(),
    });

    const result = await broken.authorize({
      actor: { kind: 'member', userId: OWNER },
      guildId: GUILD,
      capability: 'core.setup',
    });

    expect(result).toEqual({ allowed: false, reasonKey: 'errors.permissions_unavailable' });
    await broken.close();
  });
});

describe('a role that is deleted', () => {
  it.each([
    ['by its event', async () => dispatch('GUILD_ROLE_DELETE', { guild_id: GUILD, role_id: ROLE })],
    // A server that arrives without the role: the same as after the bot was away. Discord takes one request for all
    // members each 30 s, so the list is not asked again here.
    ['by a synchronization', async () => arrive([role(COLOR, 1)])],
  ])('leaves a command that allowed only it refused, %s', async (_, remove) => {
    dispatch('GUILD_ROLE_CREATE', { guild_id: GUILD, role: role(ROLE, 2) });
    await vi.waitFor(async () =>
      expect(await query('SELECT 1 FROM empirebot.guild_role WHERE role_id = $1', [ROLE])).toHaveLength(1),
    );
    await rule('role', ROLE, 'allow');
    await grant('core.setup');
    const before = await revision();

    await remove();

    await vi.waitFor(async () => expect(await revision()).toBe(before + 1));
    // The allow rule stays and nobody who is left matches it; the grant is gone.
    expect(await send('echo', CHANNEL, [])).toBe(DENIED);
    expect(await send('echo', CHANNEL, [COLOR])).toBe(DENIED);
    expect(await query('SELECT 1 FROM empirebot.permission_grant')).toEqual([]);
  });
});
