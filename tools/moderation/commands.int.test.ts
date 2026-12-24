// The moderation commands end to end without Discord: each enters the application the bot process builds, on a real
// PostgreSQL with the rights of bot, and the calls of a punishment reach a fake REST API.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { composeBot } from '../../apps/bot/src/compose.js';
import { deferredModerationPort } from '../../apps/bot/src/moderation-port.js';
import { catalogTrees } from '../../apps/bot/src/modules.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createTestDatabase, runMigrate, silentLogger, type TestDatabase } from '../../packages/core/src/testkit/database.testkit.js';
import { sharedMigrations } from '../../packages/db/src/index.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { sampleMigrations } from '../../packages/db/src/sample.js';
import { createModerationService, type ModerationService } from '../../packages/domain/src/index.js';
import { type BotApp, createBotApp } from '../../packages/gateway/src/app.js';
import { createRenderer } from '../../packages/gateway/src/render.js';
import {
  APPLICATION,
  CHANNEL,
  DiscordAPIError,
  Events,
  fakeDiscord,
  GUILD,
  member,
  Secret,
  Status,
} from '../../packages/gateway/src/testkit/discord.testkit.js';
import { createTranslator, readCatalogs } from '../../packages/i18n/src/index.js';
import { moderationBotPart } from '../../packages/modules/src/moderation/bot.js';
import { moderationManifest } from '../../packages/modules/src/moderation/index.js';
import { historyMessage } from '../../packages/modules/src/moderation/messages.js';
import { sampleDataManifest } from '../../packages/modules/src/sample/index.js';

const OWNER = '200000000000000009';
const MOD = '200000000000000011';
const SENIOR = '200000000000000012';
const PLAIN = '200000000000000013';
const UNVERIFIED = '200000000000000014';
const DEPUTY = '200000000000000015';
const AIDE = '200000000000000016';
const TARGET = '200000000000000021';
const HOSTILE = '200000000000000022';
const STAFF_ROLE = '300000000000000001';
const BOT_ROLE = '300000000000000002';
// Kick Members, Ban Members and Moderate Members.
const BOT_PERMISSIONS = String((1n << 1n) | (1n << 2n) | (1n << 40n));
const EPHEMERAL = 64;
const REASON = 'synthetic-reason';
const MARKUP = '@everyone <@200000000000000009> <@&300000000000000001> [synthetic](https://example.com) </ban:1>';

const manifests = [coreManifest, sampleDataManifest, moderationManifest];
const translator = createTranslator(readCatalogs(catalogTrees));
const said = (key: string, params?: Record<string, string | number>) => translator.translate('en', key, params);
const logged: string[] = [];
const discord = fakeDiscord();
const nonces = new Map<string, string>();

let database: TestDatabase;
let app: BotApp;
let authorizer: ReturnType<typeof createAuthorizer>;
let service: ModerationService;

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}
const cases = () => query('SELECT number, kind, state, closed_as FROM empirebot.moderation_case ORDER BY number');

// What Discord holds of the server, and everything asked of it.
const bans = new Map<string, string>();
const timeouts = new Map<string, string | null>();
const members = new Map<string, readonly string[]>();
const asked: string[] = [];
const messages: { userId: string; body: Record<string, unknown> }[] = [];
let refusesKicks = false;
let refusesTimeouts = false;

const missing = (code: number, route: string) =>
  new DiscordAPIError({ code, message: 'synthetic' }, code, 404, 'GET', route, {});
const userOf = (route: string) => route.split('/').at(-1) ?? '';

interface Options {
  readonly body?: Record<string, unknown>;
  readonly reason?: string;
}

function fakeGuildRoutes() {
  const { rest } = discord.client;
  const interactionPost = rest.post.bind(rest);
  const interactionPatch = rest.patch.bind(rest);
  const interactionDelete = rest.delete.bind(rest);
  rest.get = async (route) => {
    const userId = userOf(route);
    if (route.includes('/bans/')) {
      const reason = bans.get(userId);
      if (reason === undefined) throw missing(10026, route);
      return { reason };
    }
    const roles = members.get(userId);
    if (!roles) throw missing(10007, route);
    return { roles, communication_disabled_until: timeouts.get(userId) ?? null };
  };
  rest.put = async (route, options?: Options) => {
    asked.push(`ban ${userOf(route)} ${String(options?.body?.['delete_message_seconds'])} ${options?.reason}`);
    bans.set(userOf(route), options?.reason ?? '');
    members.delete(userOf(route));
    return {};
  };
  rest.delete = async (route, options) => {
    if (!route.startsWith('/guilds/')) return interactionDelete(route, options);
    const ban = route.includes('/bans/');
    asked.push(`${ban ? 'unban' : 'kick'} ${userOf(route)}`);
    if (!ban && refusesKicks) {
      throw new DiscordAPIError({ code: 50013, message: 'synthetic' }, 50013, 403, 'DELETE', route, {});
    }
    (ban ? bans : members).delete(userOf(route));
    return {};
  };
  rest.patch = async (route, options) => {
    if (!route.startsWith('/guilds/')) return interactionPatch(route, options);
    const until = (options?.body as { communication_disabled_until: string | null }).communication_disabled_until;
    asked.push(`${until ? 'timeout' : 'untimeout'} ${userOf(route)}`);
    if (refusesTimeouts) {
      throw new DiscordAPIError({ code: 50013, message: 'synthetic' }, 50013, 403, 'PATCH', route, {});
    }
    timeouts.set(userOf(route), until);
    return {};
  };
  rest.post = async (route, options) => {
    if (route === '/users/@me/channels') {
      return { id: (options?.body as { recipient_id: string }).recipient_id };
    }
    const channel = /^\/channels\/(\d+)\/messages$/.exec(route);
    if (!channel) return interactionPost(route, options);
    asked.push(`message ${channel[1]}`);
    messages.push({ userId: channel[1] ?? '', body: options?.body as Record<string, unknown> });
    return {};
  };
}

interface Sent {
  readonly content?: string;
  readonly flags?: number;
  readonly allowed_mentions?: unknown;
}
const sentOf = (body: Record<string, unknown> | undefined) => (body?.['data'] ?? body) as Sent | undefined;
const answers = () =>
  discord.calls.flatMap(({ body }) => {
    const sent = sentOf(body);
    return sent?.content === undefined ? [] : [sent];
  });

type Values = Readonly<Record<string, string | number>>;
let interactions = 0;

/** The text of the answer, and the flags of the first response, which fix who sees it: a deferred reply has none. */
async function run(subcommand: string, userId: string, values: Values): Promise<Sent> {
  const before = answers().length;
  const first = discord.calls.length;
  const target = typeof values['user'] === 'string' ? values['user'] : null;
  const options = Object.entries(values).map(([name, value]) => ({
    type: name === 'user' ? 6 : typeof value === 'number' ? 4 : 3,
    name,
    value,
  }));
  // What Discord sends along with a user option.
  const resolved = (id: string) => ({
    resolved: {
      users: { [id]: { id, username: 'u', discriminator: '0', avatar: null } },
      members: { [id]: { roles: members.get(id) ?? [], permissions: '0', joined_at: '2020-01-01T00:00:00.000Z' } },
    },
  });
  discord.build({
    id: `6100000000000000${String(++interactions).padStart(2, '0')}`,
    type: 2,
    guild_id: GUILD,
    member: member(userId, userId === PLAIN ? [] : [STAFF_ROLE]),
    data: {
      id: '700000000000000005',
      name: 'moderation',
      type: 1,
      options: [{ type: 1, name: subcommand, options }],
      ...(target !== null && resolved(target)),
    },
  });
  await vi.waitFor(() => expect(answers().length).toBeGreaterThan(before), { timeout: 10_000 });
  return { ...answers()[before], flags: sentOf(discord.calls[first]?.body)?.flags ?? 0 };
}

const role = (id: string, position: number, permissions = '0') => ({
  id,
  name: 'r',
  position,
  permissions,
  managed: false,
});
const roles = [role(GUILD, 0), role(STAFF_ROLE, 2), role(BOT_ROLE, 9, BOT_PERMISSIONS)];

async function start() {
  const dispatch = (type: string, payload: unknown) =>
    void discord.client.emit(Events.Raw, { t: type, d: payload }, 0);
  discord.client.ws.shards.set(0, {
    status: Status.Ready,
    send: ({ d }: { d: { guild_id: string; nonce: string } }) => void nonces.set(d.guild_id, d.nonce),
  } as never);
  const server = { id: GUILD, name: 'Synthetic server', owner_id: OWNER, joined_at: '2026-01-01T00:00:00.000Z' };
  // The library's own cache, where the port reads the roles of the bot.
  (discord.client.guilds as unknown as { _add(data: object, cache: boolean): unknown })._add(
    { ...server, preferred_locale: 'en-US', unavailable: false, roles, members: [member(APPLICATION, [BOT_ROLE])] },
    true,
  );
  dispatch('READY', { guilds: [{ id: GUILD }] });
  const channel = { id: CHANNEL, type: 0, name: 'c', position: 0, parent_id: null, permission_overwrites: [] };
  dispatch('GUILD_CREATE', { ...server, roles, channels: [channel] });
  await vi.waitFor(() => expect(nonces.has(GUILD)).toBe(true));
  const chunk = [...members].map(([id, held]) => ({
    user: { id },
    roles: held,
    joined_at: '2026-01-02T03:04:05.000Z',
  }));
  dispatch('GUILD_MEMBERS_CHUNK', {
    guild_id: GUILD,
    members: chunk,
    chunk_index: 0,
    chunk_count: 1,
    nonce: nonces.get(GUILD),
  });
  await vi.waitFor(async () =>
    expect(await query('SELECT state FROM empirebot.guild_sync WHERE guild_id = $1', [GUILD])).toEqual([
      { state: 'fresh' },
    ]),
  );
}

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
  fakeGuildRoutes();
  const composed = composeBot({
    pool,
    authorizer,
    manifests,
    logger,
    memberData: { pseudonymKey: new Secret('synthetic-key'.repeat(3)), tombstoneDays: 45, enqueueErase: async () => undefined },
    alerts: { threshold: 3, windowMinutes: 10, sender: { send: (...alert) => app.sendAlert(...alert) } },
  });
  service = createModerationService({
    pool,
    authorizer,
    port: deferredModerationPort(() => app.moderation),
    staff: composed.alerts.staffNotices,
    limit: { punishments: 10, windowMinutes: 10 },
    logger,
  });
  app = createBotApp({
    modules: [{ manifest: sampleDataManifest }, { manifest: moderationManifest, bot: moderationBotPart(service) }],
    translator,
    ...composed,
    logger,
    token: new Secret('synthetic-token'),
    allowedGuildIds: [],
    mirror: createMirrorStore(pool),
    createClient: () => client,
  });
  await app.start();
  for (const userId of [OWNER, MOD, SENIOR, UNVERIFIED, DEPUTY, AIDE]) members.set(userId, [STAFF_ROLE]);
  for (const userId of [PLAIN, TARGET, HOSTILE]) members.set(userId, []);
  members.set(APPLICATION, [BOT_ROLE]);
  await start();
  await query(
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
     SELECT $1, $2, capability, 'allow' FROM unnest($3::text[]) AS capability`,
    [GUILD, STAFF_ROLE, moderationManifest.capabilities.map(({ key }) => key)],
  );
  for (const userId of [OWNER, MOD, SENIOR, PLAIN, DEPUTY, AIDE]) {
    await query('INSERT INTO empirebot.staff_verification (user_id) VALUES ($1)', [userId]);
  }
});
afterAll(async () => {
  await app.stop();
  await authorizer.close();
  await database.drop();
});
beforeEach(() => {
  asked.length = 0;
  messages.length = 0;
});

const why = { user: TARGET, reason: REASON };
const COMMANDS: [string, Values][] = [
  ['ban', why],
  ['unban', why],
  ['kick', why],
  ['mute', { user: TARGET, duration: '1h', reason: REASON }],
  ['unmute', why],
  ['warn', why],
  ['unwarn', { case: 1, reason: REASON }],
  ['history', { user: TARGET }],
];

describe('before it may be used', () => {
  it('is off in a server until staff turn it on', async () => {
    const answer = await run('warn', OWNER, why);

    expect(answer.content).toBe(said('errors.module_disabled'));
    expect([asked, await cases()]).toEqual([[], []]);
    await query(
      `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled, updated_by)
       VALUES ($1, 'moderation', true, $2)`,
      [GUILD, OWNER],
    );
  });

  type Refusal = [command: string, userId: string, values: Values, reason: string];
  const refusals = COMMANDS.flatMap(([command, values]): Refusal[] => {
    const denied: Refusal = [command, PLAIN, values, 'errors.denied'];
    // The history is not a sensitive capability.
    return command === 'history' ? [denied] : [denied, [command, UNVERIFIED, values, 'errors.two_factor_required']];
  });

  it.each(refusals)('refuses /moderation %s of %s', async (command, userId, values, reason) => {
    const answer = await run(command, userId, values);

    expect(answer.content).toBe(said(reason));
    expect((answer.flags ?? 0) & EPHEMERAL).toBe(EPHEMERAL);
    expect([asked, await cases()]).toEqual([[], []]);
  });
});

// In order: each command is used once, as its cooldown is by the real clock.
describe('each command', () => {
  const lines = (...texts: string[]) => texts.join('\n');
  const done = (number: number, ...more: string[]) =>
    lines(said('moderation.result.applied', { number }), ...more, said('moderation.message.sent'));

  it('ban tells the member first, and unban lifts it', async () => {
    const answer = await run('ban', MOD, { ...why, delete: '1d' });

    expect([answer.content, answer.flags]).toEqual([done(1, said('moderation.result.permanent')), EPHEMERAL]);
    expect(asked).toEqual([`message ${TARGET}`, `ban ${TARGET} 86400 #1 ${MOD} ${REASON}`]);
    expect(messages[0]?.body['content']).toBe(
      lines(
        said('moderation.notice.ban', { server: 'Synthetic server', number: 1 }),
        said('moderation.notice.permanent'),
        said('moderation.notice.reason', { reason: REASON }),
      ),
    );

    expect((await run('unban', MOD, why)).content).toBe(said('moderation.lifted', { number: 1 }));
    expect(asked.at(-1)).toBe(`unban ${TARGET}`);
    members.set(TARGET, []);
  });

  it('kick removes the member', async () => {
    expect((await run('kick', MOD, why)).content).toBe(done(2));
    expect(asked).toEqual([`message ${TARGET}`, `kick ${TARGET}`]);
    members.set(TARGET, []);
  });

  it('mute times the member out for the chosen time, and unmute ends it', async () => {
    const before = Date.now();
    const answer = await run('mute', MOD, { user: TARGET, duration: '1h', reason: REASON });

    expect(answer.content).toBe(done(3));
    const until = Date.parse(timeouts.get(TARGET) ?? '');
    expect(until - before).toBeGreaterThan(3_500_000);
    expect(until - before).toBeLessThan(3_700_000);
    expect(messages[0]?.body['content']).toContain(said('moderation.notice.duration.1h'));

    expect((await run('unmute', MOD, why)).content).toBe(said('moderation.lifted', { number: 3 }));
    expect(timeouts.get(TARGET)).toBeNull();
  });

  it('warn only writes and tells, and unwarn voids it', async () => {
    expect((await run('warn', MOD, why)).content).toBe(done(4));
    expect(asked).toEqual([`message ${TARGET}`]);

    const voided = await run('unwarn', MOD, { case: 4, reason: REASON });
    expect(voided.content).toBe(said('moderation.voided', { number: 4 }));
  });

  it('history shows the cases to who asked alone', async () => {
    const answer = await run('history', MOD, { user: TARGET });

    expect(answer.flags).toBe(EPHEMERAL);
    expect(answer.content).toContain(said('moderation.history.title', { user: TARGET }));
    expect(answer.content).toContain(
      said('moderation.history.totals', { bans: 1, kicks: 1, mutes: 1, warns: 1 }),
    );
    expect(answer.content).toContain(said('moderation.history.by', { author: MOD }));
    expect(answer.content?.split('\n')).toContain(said('moderation.history.closed.voided'));
    expect(await cases()).toMatchObject([
      { number: 1, kind: 'ban', state: 'applied', closed_as: 'lifted' },
      { number: 2, kind: 'kick', state: 'applied' },
      { number: 3, kind: 'mute', state: 'applied', closed_as: 'lifted' },
      { number: 4, kind: 'warn', state: 'applied', closed_as: 'voided' },
    ]);
  });
});

// Each by someone who has not used that command yet, as the cooldown goes.
describe('a command that cannot be done', () => {
  const latest = async () => Number((await cases()).at(-1)?.['number']);

  it('says why: the reason, the hierarchy, or a case that already stands', async () => {
    const broken = await run('ban', OWNER, { user: TARGET, reason: 'two\nlines' });
    expect(broken.content).toBe(said('moderation.errors.invalid_reason'));

    const above = await run('ban', DEPUTY, { user: SENIOR, reason: REASON });
    expect(above.content).toBe(said('errors.target_above_you'));
    expect(asked).toEqual([]);

    await run('mute', OWNER, { user: TARGET, duration: '1d', reason: REASON });
    const again = await run('mute', SENIOR, { user: TARGET, duration: '1m', reason: REASON });
    expect(again.content).toBe(said('moderation.errors.already', { number: await latest() }));
  });

  it('shows when a standing mute ends, and that someone has no case, without a hierarchy', async () => {
    const standing = await run('history', DEPUTY, { user: TARGET });
    const none = await run('history', AIDE, { user: SENIOR });

    expect(standing.content).toContain('Ends ');
    expect(none.content).toBe(said('moderation.history.empty', { user: SENIOR }));
  });

  it('tells the member that what was announced was not applied, when Discord refuses it', async () => {
    refusesKicks = true;
    try {
      const answer = await run('kick', DEPUTY, { user: TARGET, reason: REASON });
      const number = await latest();

      expect(answer.content).toBe(
        [said('moderation.result.failed', { number }), said('moderation.message.sent')].join('\n'),
      );
      expect(messages.at(-1)?.body['content']).toBe(
        said('moderation.notice.not_applied', { server: 'Synthetic server', number }),
      );
    } finally {
      refusesKicks = false;
    }
  });

  it('takes no case number the database could not hold', async () => {
    const answer = await run('unwarn', AIDE, { case: 2_147_483_648, reason: REASON });

    expect(answer.content).toBe(said('errors.invalid_input'));
  });

  it('closes a mute already ended by hand, without a call', async () => {
    const number = Number((await cases()).find((one) => one['kind'] === 'mute' && one['closed_as'] === null)?.['number']);
    timeouts.delete(TARGET);

    const answer = await run('unmute', DEPUTY, { user: TARGET, reason: REASON });

    expect(answer.content).toBe(said('moderation.already_gone', { number }));
    expect(asked).toEqual([]);
  });

  it('says nothing of a direct message for a mute that Discord refused, as none was tried', async () => {
    refusesTimeouts = true;
    try {
      const answer = await run('mute', AIDE, { user: TARGET, duration: '1m', reason: REASON });

      expect(answer.content).toBe(said('moderation.result.failed', { number: await latest() }));
      expect(messages).toEqual([]);
    } finally {
      refusesTimeouts = false;
    }
  });
});

/** Markdown that would link or mention: none of these may reach Discord unescaped. */
const LIVE = /(?<!\\)(<[@/]|\[synthetic\])/;

describe('text a member or a staff member wrote', () => {
  it('links and mentions nothing in the message, the reply or the history', async () => {
    const reply = await run('warn', SENIOR, { user: HOSTILE, reason: MARKUP });
    const history = await run('history', SENIOR, { user: HOSTILE });

    const told = messages[0]?.body;
    for (const text of [told?.['content'], history.content]) {
      expect(text).toContain('@everyone');
      expect(text).not.toMatch(LIVE);
    }
    expect(told?.['allowed_mentions']).toEqual({ parse: [] });
    expect(reply.content).not.toContain('synthetic');
    for (const sent of [reply, history]) expect(sent.allowed_mentions).toMatchObject({ parse: [] });
  });

  it('says when a temporary ban ends, to the member, to staff and in the history', async () => {
    members.set(TARGET, []);
    messages.length = 0;

    const answer = await run('ban', SENIOR, { user: TARGET, duration: '3d', reason: REASON });

    const [made] = (await query(
      'SELECT number, ends_at FROM empirebot.moderation_case ORDER BY number DESC LIMIT 1',
    )) as { number: number; ends_at: Date }[];
    const date = `${made?.ends_at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    expect(answer.content?.split('\n')).toContain(said('moderation.result.ends', { date }));
    expect(String(messages[0]?.body['content']).split('\n')).toEqual(
      expect.arrayContaining([said('moderation.notice.duration.3d'), said('moderation.notice.ends', { date })]),
    );
    // By one who reads no other history, as the cooldown goes; reading needs no two-factor.
    const history = await run('history', UNVERIFIED, { user: TARGET });
    expect(history.content).toContain(`until ${date}`);
  });

  it('still fits one page when 5 long reasons all need escaping', async () => {
    const staff = {
      guildId: GUILD,
      channelId: null,
      actor: { kind: 'member', userId: SENIOR },
      interaction: { actorRoleIds: [STAFF_ROLE] },
    } as const;
    for (const [at, mark] of ['*', '[', '*', '[', '*'].entries()) {
      const outcome = await service.punish({
        staff,
        requestId: `long-${at}`,
        kind: 'warn',
        targetId: HOSTILE,
        reason: mark.repeat(512),
        notice: ({ number }) => ({ key: 'moderation.notice.not_applied', params: { number } }),
      });
      expect(outcome).toMatchObject({ ok: true });
    }

    const page = (await run('history', OWNER, { user: HOSTILE })).content ?? '';

    expect(page.length).toBeLessThanOrEqual(2000);
    expect(page.match(/Reason: /g)).toHaveLength(5);
    expect(page).toContain(said('moderation.history.page', { page: 1, pages: 2 }));
  });

  const longestShapes = ['warn', 'ban'].flatMap((kind) =>
    ['en', 'pt-BR'].flatMap((locale) =>
      (['not_found', 'lifted_by_hand', 'replaced'] as const).map((closedAs) => [locale, kind, closedAs] as const),
    ),
  );

  it.each(longestShapes)('fits a page in %s of %s cases closed as %s, as long as they get', (locale, kind, closedAs) => {
    const at = new Date('2026-12-28T23:59:00Z');
    const id = '18446744073709551615';
    const longest = {
      guildId: GUILD,
      number: 2_147_483_647,
      kind: kind as 'warn' | 'ban',
      targetId: id,
      authorId: id,
      authorErased: false,
      rule: null,
      reason: '['.repeat(512),
      state: 'unknown',
      messageSent: false,
      createdAt: at,
      endsAt: at,
      undoBy: null,
      undoReason: null,
      closedAt: at,
      closedAs,
    } as const;
    const totals = { ban: 1_000_000, kick: 1_000_000, mute: 1_000_000, warn: 1_000_000 };
    const cases = Array.from({ length: 5 }, () => longest);

    const spec = historyMessage({ user: id, page: 800_000, pageSize: 5, totals, cases });
    const renderer = createRenderer(translator, 'moderation', () => undefined);

    expect(renderer.message(spec, { locale, gender: null }).content.length).toBeLessThanOrEqual(2000);
  });

  it('is in no log', () => {
    expect(logged.join('')).not.toContain(REASON);
    expect(logged.join('')).not.toContain('example.com');
  });
});
