// End to end without Discord: /bot and its components enter the application the bot process builds, on a real PostgreSQL
// with the rights of bot, and the alerts go out through the same REST client. It lives here because it joins several
// packages and the testkits of two.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { composeBot } from '../../apps/bot/src/compose.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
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
  button,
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
  select,
  slash,
  Status,
  USER,
} from '../../packages/gateway/src/testkit/discord.testkit.js';

const OWNER = '200000000000000009';
const BOT_ROLE = '300000000000000002';
const SPARE = '300000000000000003';
const ELSEWHERE = '100000000000000011';
const VOICE = '100000000000000012';
const DM = '800000000000000001';
const MINUTE = 60_000;

const translator = labTranslator();
const said = (key: string, params?: Record<string, string | number>) => translator.translate('en', key, params);
const DENIED = said('errors.denied');
/** A direct message says which server it is about. */
const toOwner = (...texts: string[]) => [[said('core.alerts.server', { server: GUILD }), ...texts].join('\n')];

const discord = fakeDiscord();
const manifests = [coreManifest, labManifest];
const unreachable = new Set<string>();
let database: TestDatabase;
let app: BotApp;
let authorizer: ReturnType<typeof createAuthorizer>;
let alerts: ReturnType<typeof composeBot>['alerts'];
let nonce = '';
let time = 0;

interface Component {
  readonly custom_id: string;
  readonly default_values?: readonly { readonly id: string }[];
}
interface Sent {
  readonly content: string;
  readonly components?: readonly { readonly components: readonly Component[] }[];
  readonly allowed_mentions?: unknown;
}

const sentOf = (body: Record<string, unknown> | undefined) => (body?.['data'] ?? body) as Sent | undefined;
/** Every message that left the bot: answers to interactions and alerts alike. */
const messages = () =>
  discord.calls.flatMap(({ route, body }) => {
    const sent = sentOf(body);
    return sent?.content === undefined ? [] : [{ route, ...sent }];
  });
const postedTo = (channelId: string) =>
  messages()
    .filter(({ route }) => route === `/channels/${channelId}/messages`)
    .map(({ content }) => content);

const role = (id: string, position: number) => ({ id, name: 'r', position, permissions: '0', managed: false });
const channel = (id: string, type: number) => ({
  id,
  type,
  name: 'c',
  position: 0,
  parent_id: null,
  permission_overwrites: [],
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

const ALL_ROLES = [role(ROLE, 2), role(SPARE, 1)];
const ALL_CHANNELS = [channel(CHANNEL, 0), channel(ELSEWHERE, 0), channel(VOICE, 2)];

const arrive = (roles = ALL_ROLES, channels = ALL_CHANNELS) =>
  dispatch('GUILD_CREATE', {
    id: GUILD,
    name: 'server',
    owner_id: OWNER,
    joined_at: '2026-01-01T00:00:00.000Z',
    roles: [role(GUILD, 0), role(BOT_ROLE, 9), ...roles],
    channels,
  });

// Brings back what a test removed, as Discord would tell it.
async function restore() {
  for (const one of ALL_ROLES) dispatch('GUILD_ROLE_CREATE', { guild_id: GUILD, role: one });
  for (const one of ALL_CHANNELS) dispatch('CHANNEL_CREATE', { guild_id: GUILD, ...one });
  await vi.waitFor(async () => {
    expect(await query('SELECT 1 FROM empirebot.guild_role WHERE role_id = $1', [SPARE])).toHaveLength(1);
    expect(await query('SELECT 1 FROM empirebot.guild_channel WHERE channel_id = $1', [ELSEWHERE])).toHaveLength(1);
  });
}

async function synchronize() {
  arrive();
  await vi.waitFor(() => expect(nonce).not.toBe(''));
  const members = [mirrored(USER), mirrored(OTHER), mirrored(OWNER), mirrored(APPLICATION, [BOT_ROLE])];
  dispatch('GUILD_MEMBERS_CHUNK', { guild_id: GUILD, members, chunk_index: 0, chunk_count: 1, nonce });
  await vi.waitFor(async () =>
    expect(await query('SELECT state FROM empirebot.guild_sync')).toEqual([{ state: 'fresh' }]),
  );
}

const answers = () => messages().filter(({ route }) => !route.startsWith('/channels/'));

/** The answers to one interaction: `count` of them, as a refusal after a redraw is a second one. */
async function interact(payload: Record<string, unknown>, userId = OWNER, count = 1): Promise<Sent[]> {
  const before = answers().length;
  discord.build({ ...payload, member: member(userId, []) });
  await vi.waitFor(() => expect(answers().length).toBeGreaterThanOrEqual(before + count), { timeout: 5000 });
  return answers().slice(before);
}

const command = (name: string, options: object[] = [], resolved?: object) => ({
  ...slash(name),
  data: {
    id: '700000000000000002',
    name: 'bot',
    type: 1,
    options: [{ type: 1, name, options }],
    ...(resolved && { resolved }),
  },
});

const on = (userId: string) => ({ users: { [userId]: { id: userId, username: 'u', discriminator: '0' } } });
const block = (userId = OTHER) =>
  command(
    'block',
    [
      { type: 6, name: 'member', value: userId },
      { type: 3, name: 'reason', value: 'spam <@1> @everyone' },
    ],
    on(userId),
  );
const unblock = (userId = OTHER) => command('unblock', [{ type: 6, name: 'member', value: userId }], on(userId));

function componentOf(sent: Sent | undefined, action: string): Component {
  const found = sent?.components?.flatMap((row) => row.components).find((one) => one.custom_id.includes(action));
  if (!found) throw new Error(`no component ${action} in ${JSON.stringify(sent)}`);
  return found;
}
const idOf = (sent: Sent | undefined, action: string) => componentOf(sent, action).custom_id;
const chosen = (sent: Sent | undefined, action: string) =>
  componentOf(sent, action).default_values?.map(({ id }) => id) ?? [];

/** The value a menu of /bot permissions uses for a capability or command: the one whose label says it. */
function valueOf(sent: Sent | undefined, action: string, label: string): string {
  const menu = componentOf(sent, action) as unknown as { options: { label: string; value: string }[] };
  const option = menu.options.find((one) => one.label === label);
  if (!option) throw new Error(`no option ${label}`);
  return option.value;
}

async function openSubject(kind: 'capability' | 'command', label: string): Promise<Sent> {
  const [home] = await interact(command('permissions'));
  const action = `perm-${kind}`;
  const [screen] = await interact(select(idOf(home, action), [valueOf(home, action, label)]));
  if (!screen) throw new Error('no screen');
  return screen;
}

const grants = () => query('SELECT role_id, capability, effect FROM empirebot.permission_grant ORDER BY 1, 2');
const rules = () =>
  query(
    `SELECT command_key, subject_type, subject_id, effect, cooldown_seconds
       FROM empirebot.command_rule ORDER BY 1, 2, 3`,
  );
const allowRule = (subjectType: 'role' | 'channel', subjectId: string) =>
  query(
    `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, effect)
     VALUES ($1, 'lab.echo', $2, $3, 'allow')`,
    [GUILD, subjectType, subjectId],
  );
const rawGrant = (capability: string) =>
  query(
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, $3, 'allow')`,
    [GUILD, ROLE, capability],
  );
const rawSwitch = (moduleId: string) =>
  query('INSERT INTO empirebot.guild_module (guild_id, module_id, enabled) VALUES ($1, $2, false)', [
    GUILD,
    moduleId,
  ]);
const notices = async () => Number((await query('SELECT count(*) AS total FROM empirebot.change_notice'))[0]?.['total']);
const alertChannel = (channelId: string) =>
  query('INSERT INTO empirebot.guild_alert_channel (guild_id, channel_id) VALUES ($1, $2)', [GUILD, channelId]);

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  const pool = database.pool('empirebot_bot');
  const logger = silentLogger();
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
  const record = client.rest.post.bind(client.rest);
  client.rest.post = async (route, options) => {
    const answer = await record(route, options);
    if (unreachable.has(route)) throw Object.assign(new Error('Missing Access'), { code: 50001 });
    return route === '/users/@me/channels' ? { id: DM } : answer;
  };
  const composed = composeBot({
    pool,
    authorizer,
    manifests,
    logger,
    memberData: { pseudonymKey: new Secret('synthetic-key'.repeat(3)), tombstoneDays: 45, enqueueErase: async () => undefined },
    alerts: {
      threshold: 3,
      windowMinutes: 10,
      now: () => time,
      sender: {
        // The library's cache holds the server only while an alert is posted: the interactions here are built without it.
        send(...alert) {
          client.guilds.cache.set(GUILD, { id: GUILD, preferredLocale: 'en-US' } as never);
          const sent = app.sendAlert(...alert);
          client.guilds.cache.delete(GUILD);
          return sent;
        },
      },
    },
  });
  alerts = composed.alerts;
  app = createBotApp({
    modules: [{ manifest: labManifest, bot: labBot() }],
    translator,
    ...composed,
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
  dispatch('READY', { guilds: [{ id: GUILD }] });
  await synchronize();
});

afterAll(async () => {
  await app.stop();
  await authorizer.close();
  await database.drop();
});

beforeEach(async () => {
  for (const table of [
    'command_rule',
    'permission_grant',
    'member_block',
    'guild_module',
    'guild_alert_channel',
    'staff_verification',
  ]) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  await recordStaffVerification(database.pool('empirebot_web'), OWNER);
  await query('DELETE FROM empirebot.change_notice');
  // Past the window of the test before.
  time += 11 * MINUTE;
  unreachable.clear();
  discord.calls.length = 0;
});

describe('each command, allowed and refused', () => {
  it.each(['modules', 'language', 'permissions', 'alerts'])('/bot %s', async (name) => {
    expect((await interact(command(name), USER))[0]?.content).toBe(DENIED);

    const [screen] = await interact(command(name));

    expect(screen?.content).not.toBe(DENIED);
    expect(screen?.components?.length).toBeGreaterThan(0);
  });

  it('/bot block and /bot unblock, without repeating the reason', async () => {
    expect((await interact(block(), USER))[0]?.content).toBe(DENIED);
    expect(await query('SELECT user_id FROM empirebot.member_block')).toEqual([]);

    const [done] = await interact(block());
    expect(done?.content).toBe(said('core.block.done', { member: OTHER }));
    expect(await query('SELECT user_id, expires_at FROM empirebot.member_block')).toEqual([
      { user_id: OTHER, expires_at: null },
    ]);

    expect((await interact(unblock(), USER))[0]?.content).toBe(DENIED);
    expect((await interact(unblock()))[0]?.content).toBe(said('core.unblock.done', { member: OTHER }));
    expect(await query('SELECT user_id FROM empirebot.member_block')).toEqual([]);
  });

  it('/bot unsuspend lifts a suspension, for the owner', async () => {
    await query('INSERT INTO empirebot.staff_suspension (guild_id, user_id) VALUES ($1, $2)', [GUILD, OTHER]);
    const unsuspend = () => command('unsuspend', [{ type: 6, name: 'user', value: OTHER }], on(OTHER));
    try {
      expect((await interact(unsuspend(), USER))[0]?.content).toBe(DENIED);
      expect((await interact(unsuspend()))[0]?.content).toBe(said('core.unsuspend.done', { member: OTHER }));
      expect((await interact(unsuspend()))[0]?.content).toBe(said('errors.not_suspended'));
      expect(await query('SELECT lifted_by FROM empirebot.staff_suspension')).toEqual([{ lifted_by: OWNER }]);
    } finally {
      await query('DELETE FROM empirebot.staff_suspension');
    }
  });

  it('/bot block refuses to block oneself, and /bot unblock a member who is not blocked', async () => {
    expect((await interact(block(OWNER)))[0]?.content).toBe(said('errors.target_self'));
    expect((await interact(unblock()))[0]?.content).toBe(said('errors.not_blocked'));
    expect(await query('SELECT user_id FROM empirebot.member_block')).toEqual([]);
  });

  it('refuses a value no menu offered, and writes nothing', async () => {
    const [modules] = await interact(command('modules'));
    const [language] = await interact(command('language'));
    const screen = await openSubject('command', '/lab echo');
    const [cooldown] = await interact(button(idOf(screen, 'perm-cooldown:')));
    const [alertsScreen] = await interact(command('alerts'));

    const forged = [
      select(idOf(modules, 'module-pick'), ['drop:lab']),
      button(idOf(language, 'language-set:en').replace(/en$/, 'xx')),
      select(idOf(cooldown, 'perm-seconds'), ['7']),
      select(idOf(alertsScreen, 'alerts-channel'), []),
    ];
    for (const payload of forged) {
      expect((await interact(payload))[0]?.content).toBe(said('errors.invalid_input'));
    }

    const [, unknown] = await interact(select(idOf(modules, 'module-pick'), ['off:nothing']), OWNER, 2);
    expect(unknown?.content).toBe(said('errors.unknown_module'));
    expect(await query('SELECT module_id FROM empirebot.guild_module')).toEqual([]);
    expect(await rules()).toEqual([]);
  });

  it('/bot block for a while ends by itself', async () => {
    const payload = block();
    payload.data.options[0]?.options.push({ type: 3, name: 'duration', value: '1d' });

    await interact(payload);

    expect(
      await query(
        `SELECT expires_at - now() BETWEEN interval '23 hours' AND interval '25 hours' AS tomorrow
           FROM empirebot.member_block`,
      ),
    ).toEqual([{ tomorrow: true }]);
  });

  it('a sensitive one asks for a recent two-factor verification', async () => {
    await query('DELETE FROM empirebot.staff_verification');

    expect((await interact(command('permissions')))[0]?.content).toBe(said('errors.two_factor_required'));
    expect((await interact(block()))[0]?.content).toBe(said('errors.two_factor_required'));
  });

  it('a component of a screen, pressed by someone without the capability', async () => {
    const [screen] = await interact(command('modules'));
    const id = idOf(screen, 'module-pick');

    expect((await interact(select(id, ['off:lab']), USER))[0]?.content).toBe(DENIED);
    expect(await query('SELECT module_id FROM empirebot.guild_module')).toEqual([]);

    const [off] = await interact(select(id, ['off:lab']));
    const state = () => query('SELECT module_id, enabled FROM empirebot.guild_module');
    expect(await state()).toEqual([{ module_id: 'lab', enabled: false }]);

    // The old choice again changes nothing: it says off, not the other way round.
    await interact(select(id, ['off:lab']));
    expect(await state()).toEqual([{ module_id: 'lab', enabled: false }]);

    await interact(select(idOf(off, 'module-pick'), ['on:lab']));
    expect(await state()).toEqual([{ module_id: 'lab', enabled: true }]);
  });

  it('/bot language changes the language of the server', async () => {
    const [screen] = await interact(command('language'));

    const [changed] = await interact(button(idOf(screen, 'language-set:en')));

    expect(changed?.content).toBe(said('core.language.current.en'));
  });
});

describe('/bot permissions', () => {
  it('writes what a menu says, and shows the current state for a stale revision', async () => {
    const screen = await openSubject('capability', 'lab.manage');
    const allow = idOf(screen, 'perm-allow');

    const [saved] = await interact(select(allow, [ROLE]));
    expect(chosen(saved, 'perm-allow')).toEqual([ROLE]);
    expect(await grants()).toEqual([{ role_id: ROLE, capability: 'lab.manage', effect: 'allow' }]);

    // The same menu again, as on a screen left open.
    const [current, refusal] = await interact(select(allow, [SPARE]), OWNER, 2);
    expect(chosen(current, 'perm-allow')).toEqual([ROLE]);
    expect(refusal?.content).toBe(said('errors.stale_revision'));
    expect(await grants()).toHaveLength(1);
  });

  it('writes the rules and the waiting times of a command', async () => {
    const screen = await openSubject('command', '/lab echo');
    const [denied] = await interact(select(idOf(screen, 'perm-deny-channel'), [ELSEWHERE]));
    const [allowed] = await interact(select(idOf(denied, 'perm-allow:'), [ROLE]));
    // Threads follow their channel: the menus do not offer them.
    const offered = componentOf(allowed, 'perm-allow-channel') as unknown as { channel_types: number[] };
    expect(offered.channel_types.filter((type) => type >= 10 && type <= 12)).toEqual([]);
    expect(offered.channel_types).toContain(0);

    const [cooldown] = await interact(button(idOf(allowed, 'perm-cooldown:')));
    const [timed] = await interact(select(idOf(cooldown, 'perm-seconds'), ['60']));
    await interact(select(idOf(timed, 'perm-cooldown-role'), [ROLE]));

    expect(await rules()).toEqual([
      { command_key: 'lab.echo', subject_type: 'channel', subject_id: ELSEWHERE, effect: 'deny', cooldown_seconds: null },
      { command_key: 'lab.echo', subject_type: 'role', subject_id: ROLE, effect: 'allow', cooldown_seconds: 60 },
    ]);
  });

  it('says which roles a choice took off a menu', async () => {
    const screen = await openSubject('capability', 'lab.manage');
    const [saved] = await interact(select(idOf(screen, 'perm-allow'), [ROLE]));

    const [, notice] = await interact(select(idOf(saved, 'perm-allow'), [SPARE]), OWNER, 2);

    expect(notice?.content).toBe(said('core.permissions.cleared.role', { ids: ROLE }));
  });

  it('asks before it gives a capability to a role that members hold, and takes one yes from who chose', async () => {
    await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, $3)', [
      GUILD,
      USER,
      SPARE,
    ]);
    try {
      const screen = await openSubject('capability', 'lab.manage');
      const [, asked] = await interact(select(idOf(screen, 'perm-allow'), [SPARE]), OWNER, 2);
      expect(asked?.content).toContain(said('errors.confirm_role_held'));
      expect(asked?.content).toContain(said('core.permissions.heldLine', { role: SPARE, count: 1 }));
      expect(await grants()).toEqual([]);

      const confirm = idOf(asked, 'perm-confirm');
      const [other] = await interact(button(confirm), OTHER);
      expect(other?.content).toBe(DENIED);
      const [confirmed] = await interact(button(confirm));
      expect(confirmed?.content).toBe(said('core.permissions.confirmed'));
      const [again] = await interact(button(confirm));
      expect(again?.content).toBe(said('errors.stale_revision'));
      expect(await grants()).toEqual([{ role_id: SPARE, capability: 'lab.manage', effect: 'allow' }]);
    } finally {
      await query('DELETE FROM empirebot.member_role WHERE role_id = $1', [SPARE]);
    }
  });

  it('offers a waiting time written elsewhere, so that it can be cleared', async () => {
    await query(
      `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, cooldown_seconds)
       VALUES ($1, 'lab.echo', 'role', $2, 42)`,
      [GUILD, ROLE],
    );
    const screen = await openSubject('command', '/lab echo');
    const [cooldown] = await interact(button(idOf(screen, 'perm-cooldown:')));
    const [timed] = await interact(select(idOf(cooldown, 'perm-seconds'), ['42']));
    expect(chosen(timed, 'perm-cooldown-role')).toEqual([ROLE]);

    await interact(select(idOf(timed, 'perm-cooldown-role'), []), OWNER, 2);

    expect(await rules()).toEqual([]);
  });

  it('shows entries of a deleted role and removes them only when asked', async () => {
    await allowRule('role', ROLE);
    await allowRule('role', '300000000000000099');

    const screen = await openSubject('command', '/lab echo');
    expect(screen.content).toContain(said('core.permissions.commandGone', { name: '/lab echo', gone: 1 }));

    const [cleaned] = await interact(button(idOf(screen, 'perm-clean')));
    expect(cleaned?.content).toBe(said('core.permissions.command', { name: '/lab echo', gone: 0 }));
    expect(await rules()).toMatchObject([{ subject_id: ROLE }]);
  });

  it('shows the last page of modules for a page that is past the end', async () => {
    const [modules] = await interact(command('modules'));
    const past = idOf(modules, 'module-pick').replace('module-pick', 'module-page').replace(/0$/, '7');

    const [screen] = await interact(button(past));

    expect(idOf(screen, 'module-pick')).toBe(idOf(modules, 'module-pick'));
  });

  it('goes back to the list, also from an id that names nothing it has', async () => {
    const screen = await openSubject('command', '/lab echo');
    const [cooldown] = await interact(button(idOf(screen, 'perm-cooldown:')));
    const [back] = await interact(button(idOf(cooldown, 'perm-open')));
    const [home] = await interact(button(idOf(back, 'perm-home')));
    expect(home?.content).toBe(said('core.permissions.home'));

    const forged = idOf(back, 'perm-allow:').replace(/.{13}$/, 'AAAAAAAAAAAA0');
    const [list, refusal] = await interact(select(forged, [ROLE]), OWNER, 2);
    expect(list?.content).toBe(said('core.permissions.home'));
    expect(refusal?.content).toBe(said('errors.unknown_entry'));
    expect(await rules()).toEqual([]);
  });

  it('refuses the menu of a screen to someone without the capability', async () => {
    const screen = await openSubject('capability', 'lab.manage');

    expect((await interact(select(idOf(screen, 'perm-allow'), [ROLE]), USER))[0]?.content).toBe(DENIED);
    expect(await grants()).toEqual([]);
  });
});

describe('the alert channel', () => {
  it('is chosen and removed by staff, and each move is told where alerts went before', async () => {
    const [screen] = await interact(command('alerts'));
    expect((await interact(select(idOf(screen, 'alerts-channel'), [CHANNEL]), USER))[0]?.content).toBe(DENIED);

    const [saved] = await interact(select(idOf(screen, 'alerts-channel'), [CHANNEL]));
    expect(chosen(saved, 'alerts-channel')).toEqual([CHANNEL]);
    // No channel before: the owner hears of it, and the new channel too.
    const moved = said('core.alerts.moved', { channel: CHANNEL, by: OWNER });
    expect(postedTo(DM)).toEqual(toOwner(moved));
    expect(postedTo(CHANNEL)).toEqual([moved]);

    // The same channel again is no change, and nothing is posted.
    discord.calls.length = 0;
    await interact(select(idOf(saved, 'alerts-channel'), [CHANNEL]));
    expect(postedTo(CHANNEL)).toEqual([]);

    await interact(button(idOf(saved, 'alerts-off')));
    expect(postedTo(CHANNEL)).toEqual([said('core.alerts.removed', { by: OWNER })]);
    // The owner is where alerts go from now on.
    expect(postedTo(DM)).toEqual(toOwner(said('core.alerts.removed', { by: OWNER })));
    expect(await query('SELECT channel_id FROM empirebot.guild_alert_channel')).toEqual([]);
  });

  it('says so when the new channel takes no message from the bot, and tells the owner', async () => {
    const [screen] = await interact(command('alerts'));
    unreachable.add(`/channels/${ELSEWHERE}/messages`);

    const [, refusal] = await interact(select(idOf(screen, 'alerts-channel'), [ELSEWHERE]), OWNER, 2);

    expect(refusal?.content).toBe(said('core.alerts.notDelivered'));
    expect(postedTo(DM)).toContain(toOwner(said('core.alerts.unreachable', { channel: ELSEWHERE }))[0]);
  });

  it('is not read or changed by the service for who may not', async () => {
    const staff = { actor: { kind: 'member', userId: USER } } as const;
    const refused = { ok: false, reasonKey: 'errors.denied' };

    expect(await alerts.channel({ guildId: GUILD, staff })).toEqual(refused);
    expect(await alerts.setChannel({ guildId: GUILD, channelId: CHANNEL, staff })).toEqual(refused);
    expect(await query('SELECT channel_id FROM empirebot.guild_alert_channel')).toEqual([]);
  });

  it('is never a channel the server does not have, or one that takes no messages', async () => {
    const [screen] = await interact(command('alerts'));

    for (const other of ['100000000000000099', VOICE]) {
      const [, refusal] = await interact(select(idOf(screen, 'alerts-channel'), [other]), OWNER, 2);
      expect(refusal?.content).toBe(said('errors.unknown_entry'));
    }
    expect(await query('SELECT channel_id FROM empirebot.guild_alert_channel')).toEqual([]);
  });
});

describe('change alerts', () => {
  const added = (capability: string, by: string) =>
    said('core.alerts.grant.added', { capability, role: ROLE, by });

  it('posts a write made past the bot, and deletes the notice', async () => {
    await alertChannel(CHANNEL);
    await rawGrant('lab.manage');

    await alerts.deliver();

    expect(postedTo(CHANNEL)).toEqual([added('lab.manage', 'postgres')]);
    expect(await notices()).toBe(0);
  });

  it('announces what the bot wrote only when it is sensitive', async () => {
    await alertChannel(CHANNEL);
    const screen = await openSubject('command', '/lab echo');
    await interact(select(idOf(screen, 'perm-allow:'), [ROLE]));
    await alerts.deliver();
    expect(postedTo(CHANNEL)).toEqual([]);
    expect(await notices()).toBe(0);

    const sensitive = await openSubject('capability', 'lab.manage');
    await interact(select(idOf(sensitive, 'perm-allow'), [ROLE]));
    await alerts.deliver();
    expect(postedTo(CHANNEL)).toEqual([added('lab.manage', 'empirebot\\_bot')]);
  });

  it.each([
    ['there is no channel', async () => undefined],
    [
      'posting in the channel fails',
      async () => {
        await alertChannel(CHANNEL);
        unreachable.add(`/channels/${CHANNEL}/messages`);
      },
    ],
  ])('tells the owner by direct message when %s', async (_, arrange) => {
    await arrange();
    await rawGrant('lab.manage');

    await alerts.deliver();

    expect(postedTo(DM)).toEqual(toOwner(added('lab.manage', 'postgres')));
    expect(await notices()).toBe(0);
  });

  it('posts each change once when two rounds meet', async () => {
    await alertChannel(CHANNEL);
    await rawGrant('lab.manage');

    void alerts.deliver();
    // The second answers with the round already running, so that a stopping bot waits for it.
    await alerts.deliver();

    expect(postedTo(CHANNEL)).toHaveLength(1);
  });

  it('keeps the notices when nobody can be told, and tries again in the next window', async () => {
    // The direct message channel may be known already: neither opening it nor posting in it works.
    const owner = ['/users/@me/channels', `/channels/${DM}/messages`];
    for (const route of owner) unreachable.add(route);
    await rawGrant('lab.manage');

    await alerts.deliver();
    await alerts.deliver();
    expect(await notices()).toBe(1);
    expect(discord.calls.filter(({ route }) => owner.includes(route))).toHaveLength(1);

    unreachable.clear();
    time += 11 * MINUTE;
    await alerts.deliver();
    expect(await notices()).toBe(0);
  });

  it('names every real change in a summary, however many made-up ones were written before it', async () => {
    await alertChannel(CHANNEL);
    for (const made of ['a', 'b', 'c', 'd']) await rawGrant(`made.up.${made}`);
    await rawGrant('lab.manage');

    await alerts.deliver();

    expect(postedTo(CHANNEL)).toEqual([
      [
        said('core.alerts.summary', { count: 5, minutes: 10 }),
        said('core.alerts.summaryUnknown', { times: 4, by: 'postgres' }),
        said('core.alerts.summaryItem', { name: 'lab.manage', times: 1, by: 'postgres' }),
      ].join('\n'),
    ]);
  });

  it('sends one summary above the threshold, then holds the rest of the window', async () => {
    await alertChannel(CHANNEL);
    for (const capability of ['lab.manage', 'core.members.block', 'core.permissions.manage']) {
      await rawGrant(capability);
    }
    await rawSwitch('lab');

    await alerts.deliver();

    const [summary, ...more] = postedTo(CHANNEL);
    expect(more).toEqual([]);
    expect(summary?.split('\n')).toHaveLength(5);
    expect(summary).toContain(said('core.alerts.summary', { count: 4, minutes: 10 }));
    expect(await notices()).toBe(0);

    await rawSwitch('other');
    await alerts.deliver();
    expect(postedTo(CHANNEL)).toHaveLength(1);
    expect(await notices()).toBe(1);
  });

  it.each([
    ['role', 'its only allowed role is deleted', SPARE, (): void => dispatch('GUILD_ROLE_DELETE', { guild_id: GUILD, role_id: SPARE })],
    [
      'channel',
      'its only allowed channel is deleted',
      ELSEWHERE,
      (): void => dispatch('CHANNEL_DELETE', { guild_id: GUILD, ...channel(ELSEWHERE, 0) }),
    ],
    ['role', 'the server arrives again without the role', SPARE, (): void => arrive([role(ROLE, 2)])],
  ] as const)('says a command lost its %s when %s', async (subject, _, gone, remove) => {
    await alertChannel(CHANNEL);
    await allowRule(subject, gone);
    await query('DELETE FROM empirebot.change_notice');

    await remove();

    const lost = said(`core.alerts.lost.${subject}`, { command: 'lab.echo', ids: gone });
    await vi.waitFor(async () => {
      await alerts.deliver();
      expect(postedTo(CHANNEL)).toEqual([lost]);
    });
    await restore();
  });

  it('says nothing while another allowed role is left', async () => {
    await alertChannel(CHANNEL);
    await allowRule('role', SPARE);
    await allowRule('role', ROLE);
    await query('DELETE FROM empirebot.change_notice');

    dispatch('GUILD_ROLE_DELETE', { guild_id: GUILD, role_id: SPARE });
    await vi.waitFor(async () =>
      expect(await query('SELECT 1 FROM empirebot.guild_role WHERE role_id = $1', [SPARE])).toEqual([]),
    );
    await alerts.deliver();

    expect(postedTo(CHANNEL)).toEqual([]);
    await restore();
  });
});

describe('no message', () => {
  it('mentions anyone, in answers or alerts', async () => {
    await rawGrant('lab.manage');
    await interact(block());
    await alerts.deliver();

    const all = messages();
    expect(all.length).toBeGreaterThan(1);
    for (const { content, allowed_mentions: mentions } of all) {
      expect(mentions).toMatchObject({ parse: [] });
      expect(content).not.toMatch(/<[@#]|@everyone|@here/);
    }
  });
});
