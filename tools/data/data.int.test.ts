// "My data" end to end without Discord: /bot data and its button enter the application the bot process builds, on a
// real PostgreSQL with the rights of bot, and the confirmed deletion runs in its real job.
import { createHmac } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { composeBot } from '../../apps/bot/src/compose.js';
import { catalogTrees } from '../../apps/bot/src/modules.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createJobs } from '../../packages/core/src/queues/jobs.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { recordGreeting, sampleMigrations } from '../../packages/db/src/sample.js';
import { sharedMigrations } from '../../packages/db/src/index.js';
import { type BotApp, createBotApp } from '../../packages/gateway/src/app.js';
import {
  APPLICATION,
  button,
  CHANNEL,
  Events,
  fakeDiscord,
  GUILD,
  member,
  OTHER,
  ROLE,
  Secret,
  Status,
  USER,
} from '../../packages/gateway/src/testkit/discord.testkit.js';
import { createTranslator, readCatalogs } from '../../packages/i18n/src/index.js';
import { sampleBotPart } from '../../packages/modules/src/sample/bot.js';
import { sampleManifest } from '../../packages/modules/src/sample/index.js';

const ELSEWHERE = '100000000000000021';
const ELSEWHERE_CHANNEL = '100000000000000022';
const OWNER = '200000000000000009';
const BOT_ROLE = '300000000000000002';
/** One per use of a command: its cooldown is in memory and by the real clock. */
const SECOND = '200000000000000003';
const KEY = 'synthetic-key'.repeat(3);
const ATTACHMENT_URL = 'https://cdn.discordapp.com/ephemeral-attachments/1/2/my-data.json';
/** Text about or by someone, which leaves neither in an export of another nor in a log. */
const REASONS = ['reason-as-actor', 'reason-as-target', 'reason-of-the-block', 'reason-set-by-them', 'reason-elsewhere'];

// The whole sample module, as a fixture with a command and member data; the shipped bot installs its data alone.
const manifests = [coreManifest, sampleManifest];
const translator = createTranslator(readCatalogs(catalogTrees));
const said = (key: string) => translator.translate('en', key);
const lines: string[] = [];
const discord = fakeDiscord();
const nonces = new Map<string, string>();

let database: TestDatabase;
let app: BotApp;
let authorizer: ReturnType<typeof createAuthorizer>;
let jobs: ReturnType<typeof createJobs>;
let data: ReturnType<typeof composeBot>['data'];

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

interface Sent {
  readonly content?: string;
  readonly flags?: number;
  readonly components?: readonly { readonly components: readonly { readonly custom_id: string }[] }[];
}
const sentOf = (body: Record<string, unknown> | undefined) => (body?.['data'] ?? body) as Sent | undefined;
const answers = () =>
  discord.calls.flatMap(({ body }) => {
    const sent = sentOf(body);
    return sent?.content === undefined ? [] : [sent];
  });

async function interact(payload: Record<string, unknown>, userId: string, guildId = GUILD): Promise<Sent> {
  const before = answers().length;
  discord.build({ ...payload, guild_id: guildId, member: member(userId) });
  await vi.waitFor(() => expect(answers().length).toBeGreaterThan(before), { timeout: 5000 });
  return answers()[before] as Sent;
}

const slashOf = (name: string, options: object[]) => ({
  type: 2,
  data: { id: '700000000000000003', name, type: 1, options },
});
const dataCommand = (sub: 'export' | 'delete') =>
  slashOf('bot', [{ type: 2, name: 'data', options: [{ type: 1, name: sub, options: [] }] }]);
/** A click on the confirmation, which was sent for that member alone (flag 64), so that its update is too. */
function click(customId: string) {
  const payload = button(customId);
  return { ...payload, message: { ...payload.message, flags: 64 } };
}
const hello = slashOf('sample', [{ type: 1, name: 'hello', options: [] }]);

const dispatch = (type: string, payload: unknown) =>
  void discord.client.emit(Events.Raw, { t: type, d: payload }, 0);

const role = (id: string, position: number) => ({ id, name: 'r', position, permissions: '0', managed: false });
const mirrored = (id: string, roles: string[] = [ROLE]) => ({
  user: { id },
  roles,
  joined_at: '2026-01-02T03:04:05.000Z',
});

async function synchronize(guildId: string, channelId: string) {
  dispatch('GUILD_CREATE', {
    id: guildId,
    name: 'server',
    owner_id: OWNER,
    joined_at: '2026-01-01T00:00:00.000Z',
    roles: [role(guildId, 0), role(BOT_ROLE, 9), role(ROLE, 2)],
    channels: [{ id: channelId, type: 0, name: 'c', position: 0, parent_id: null, permission_overwrites: [] }],
  });
  await vi.waitFor(() => expect(nonces.has(guildId)).toBe(true));
  const members = [USER, OTHER, SECOND, OWNER].map((id) => mirrored(id));
  dispatch('GUILD_MEMBERS_CHUNK', {
    guild_id: guildId,
    members: [...members, mirrored(APPLICATION, [BOT_ROLE])],
    chunk_index: 0,
    chunk_count: 1,
    nonce: nonces.get(guildId),
  });
  await vi.waitFor(async () =>
    expect(await query('SELECT state FROM empirebot.guild_sync WHERE guild_id = $1', [guildId])).toEqual([
      { state: 'fresh' },
    ]),
  );
}

const audit = (guildId: string, actor: string, target: string, reason: string) =>
  query(
    `INSERT INTO empirebot.audit_event (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome, reason)
     VALUES ($1, 'member', $2, 'test.action', 'member', $3, 'success', $4)`,
    [guildId, actor, target, reason],
  );

async function seed() {
  await query(`UPDATE empirebot.member SET locale = 'en', gender = 'female' WHERE user_id IN ($1, $2)`, [USER, OTHER]);
  for (const guildId of [GUILD, ELSEWHERE]) {
    const reason = guildId === GUILD ? 'reason-as-actor' : 'reason-elsewhere';
    await audit(guildId, USER, OTHER, reason);
    await audit(guildId, OTHER, USER, guildId === GUILD ? 'reason-as-target' : 'reason-elsewhere');
    await query(
      `INSERT INTO empirebot.member_block (guild_id, user_id, reason, author_id)
       VALUES ($1, $2, 'reason-of-the-block', $3), ($1, $4, 'reason-set-by-them', $2)`,
      [guildId, USER, OWNER, SECOND],
    );
    await query(
      `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data, updated_by)
       VALUES ($1, 'core', 1, '{}', $2)`,
      [guildId, USER],
    );
    await query('INSERT INTO empirebot.sample_greeting (guild_id, user_id) VALUES ($1, $2), ($1, $3)', [
      guildId,
      USER,
      OTHER,
    ]);
  }
  await query('INSERT INTO empirebot.staff_verification VALUES ($1, now()), ($2, now())', [USER, OTHER]);
  // Off in this server: its data is still exported and deleted.
  await query(`INSERT INTO empirebot.guild_module (guild_id, module_id, enabled) VALUES ($1, 'sample', false)`, [GUILD]);
}

/** Every row of a server or of another member, to compare before and after. */
async function others() {
  const found: Record<string, unknown[]> = {};
  for (const table of [
    'member',
    'member_role',
    'member_block',
    'guild_setting',
    'guild_module',
    'sample_greeting',
    'audit_event',
    'privacy_request',
    'deletion_tombstone',
  ]) {
    found[table] = await query(`SELECT * FROM empirebot.${table} t WHERE guild_id = $1 ORDER BY to_jsonb(t)::text`, [
      ELSEWHERE,
    ]);
  }
  for (const table of ['member', 'member_role', 'sample_greeting', 'staff_verification']) {
    const here = table === 'staff_verification' ? '' : `AND guild_id = ${GUILD}`;
    found[`${table} of another`] = await query(
      `SELECT * FROM empirebot.${table} t WHERE user_id = $1 ${here} ORDER BY to_jsonb(t)::text`,
      [OTHER],
    );
  }
  return found;
}

/** What is left about the member who asked, in the server they asked in. */
async function left() {
  const one = (sql: string) => query(sql, [GUILD, USER]);
  return {
    member: await one('SELECT locale, gender, left_at FROM empirebot.member WHERE guild_id = $1 AND user_id = $2'),
    roles: await one('SELECT role_id FROM empirebot.member_role WHERE guild_id = $1 AND user_id = $2'),
    greetings: await one('SELECT 1 FROM empirebot.sample_greeting WHERE guild_id = $1 AND user_id = $2'),
    block: await one('SELECT reason FROM empirebot.member_block WHERE guild_id = $1 AND user_id = $2'),
    authored: await one(
      `SELECT 1 FROM empirebot.member_block WHERE guild_id = $1 AND author_id = $2
       UNION ALL SELECT 1 FROM empirebot.guild_setting WHERE guild_id = $1 AND updated_by = $2`,
    ),
    verification: await query('SELECT 1 FROM empirebot.staff_verification WHERE user_id = $1', [USER]),
    audit: await query(
      `SELECT actor_id, target_id, reason FROM empirebot.audit_event
        WHERE guild_id = $1 AND action = 'test.action' ORDER BY id`,
      [GUILD],
    ),
  };
}

const requests = () =>
  query(
    `SELECT id, status FROM empirebot.privacy_request WHERE guild_id = $1 AND user_id = $2 AND kind = 'erase'
      ORDER BY created_at`,
    [GUILD, USER],
  );
const tombstones = () => query('SELECT guild_id, user_id, scope FROM empirebot.deletion_tombstone');

async function erased(requestId: string) {
  await vi.waitFor(
    async () =>
      expect(await query('SELECT status FROM empirebot.privacy_request WHERE id = $1', [requestId])).toEqual([
        { status: 'done' },
      ]),
    { timeout: 20_000, interval: 100 },
  );
}

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { series: [sharedMigrations, sampleMigrations], manifests });
  const pool = database.pool('empirebot_bot');
  const logger = silentLogger(lines);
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
  // Discord answers an upload with where the file can be fetched from.
  for (const method of ['post', 'patch'] as const) {
    const record = client.rest[method].bind(client.rest);
    client.rest[method] = async (route, options) => {
      const answer = (await record(route, options)) as object;
      return options?.files ? { ...answer, attachments: [{ id: '1', url: ATTACHMENT_URL }] } : answer;
    };
  }
  jobs = createJobs({ pool, manifests, logger, pollingIntervalSeconds: 0.5 });
  const composed = composeBot({
    pool,
    authorizer,
    manifests,
    logger,
    memberData: {
      pseudonymKey: new Secret(KEY),
      tombstoneDays: 45,
      enqueueErase: async (requestId) => {
        await jobs.send('core.erase', { requestId });
      },
    },
    alerts: { threshold: 3, windowMinutes: 10, sender: { send: (...alert) => app.sendAlert(...alert) } },
  });
  data = composed.data;
  app = createBotApp({
    modules: [{ manifest: sampleManifest, bot: sampleBotPart({ greeted: (one) => recordGreeting(pool, one) }) }],
    translator,
    ...composed,
    logger,
    token: new Secret('synthetic-token'),
    allowedGuildIds: [],
    mirror: createMirrorStore(pool),
    createClient: () => client,
  });
  await jobs.start();
  await jobs.work('core.erase', (job) => data.runErase(String(job.data['requestId'])));
  await jobs.work('core.purge', () => data.purge());
  await jobs.schedule('core.purge', '23 3 * * *', {});
  await app.start();
  client.ws.shards.set(0, {
    status: Status.Ready,
    send: ({ d }: { d: { guild_id: string; nonce: string } }) => void nonces.set(d.guild_id, d.nonce),
  } as never);
  dispatch('READY', { guilds: [{ id: GUILD }, { id: ELSEWHERE }] });
  await synchronize(GUILD, CHANNEL);
  await synchronize(ELSEWHERE, ELSEWHERE_CHANNEL);
  await seed();
});

afterAll(async () => {
  await app.stop();
  await authorizer.close();
  await jobs.stop();
  await database.drop();
});

describe('the sample command', () => {
  it('counts its use for a member of the server', async () => {
    await query(`INSERT INTO empirebot.guild_module (guild_id, module_id, enabled) VALUES ($1, 'sample', true)`, [
      ELSEWHERE,
    ]);

    await interact(hello, OWNER, ELSEWHERE);

    expect(
      await query('SELECT guild_id, greetings FROM empirebot.sample_greeting WHERE user_id = $1', [OWNER]),
    ).toEqual([{ guild_id: ELSEWHERE, greetings: 1 }]);
  });
});

describe('/bot data export', () => {
  interface Exported {
    readonly server: string;
    readonly member: string;
    readonly modules: Record<string, Record<string, unknown[]>>;
  }

  it('gives a blocked member their own data of this server, in files only they see', async () => {
    discord.calls.length = 0;

    discord.build({ ...dataCommand('export'), attachment_size_limit: 700, member: member(USER) });

    await vi.waitFor(
      async () =>
        expect(await query("SELECT status FROM empirebot.privacy_request WHERE kind = 'export'")).toEqual([
          { status: 'done' },
        ]),
      { timeout: 10_000 },
    );
    const files = discord.calls.flatMap((call) => call.files ?? []);
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) expect(file.data.byteLength).toBeLessThanOrEqual(700);
    // Deferred for this member alone, which fixes the first message; every other one says so itself.
    const [deferred, first, ...more] = discord.calls;
    expect(sentOf(deferred?.body)?.flags).toBe(64);
    expect(first?.method).toBe('patch');
    expect(more).toHaveLength(files.length - 1);
    for (const call of more) expect((sentOf(call.body)?.flags ?? 0) & 64).toBe(64);

    const parts = files.map((file) => JSON.parse(file.data.toString('utf8')) as Exported);
    for (const part of parts) expect([part.server, part.member]).toEqual([GUILD, USER]);
    const sections: Record<string, unknown[]> = {};
    for (const [moduleId, held] of parts.flatMap(({ modules }) => Object.entries(modules))) {
      for (const [name, records] of Object.entries(held)) (sections[`${moduleId}.${name}`] ??= []).push(...records);
    }
    expect(Object.keys(sections).sort()).toEqual(
      [
        'core.auditLog',
        'core.block',
        'core.blocksYouSet',
        'core.changesYouMade',
        'core.member',
        'core.memberRoles',
        'core.privacyRequests',
        'core.staffVerification',
        'sample.greetings',
      ].sort(),
    );
    expect(sections['core.member']).toMatchObject([{ locale: 'en', gender: 'female' }]);
    expect(sections['core.auditLog']).toMatchObject([{ as: 'actor' }, { as: 'target' }]);
    expect(sections['sample.greetings']).toHaveLength(1);

    const whole = files.map((file) => file.data.toString('utf8')).join();
    for (const other of [OTHER, SECOND, OWNER, ELSEWHERE, ...REASONS]) expect(whole).not.toContain(other);
  });
});

describe('/bot data delete', () => {
  let confirm = '';
  let requestId = '';
  let before: Awaited<ReturnType<typeof others>>;

  const expectNothingDone = async () => {
    expect((await requests()).map(({ status }) => status)).toEqual(['awaiting_confirmation']);
    expect(await tombstones()).toEqual([]);
    expect((await left()).greetings).toHaveLength(1);
  };

  it('asks first and deletes nothing', async () => {
    before = await others();

    const asked = await interact(dataCommand('delete'), USER);

    expect(asked.content).toBe(said('core.data.delete.confirm'));
    confirm = asked.components?.[0]?.components[0]?.custom_id ?? '';
    requestId = String((await requests())[0]?.['id']);
    expect(confirm).toContain(requestId);
    expect(confirm).not.toContain(USER);
    await expectNothingDone();
  });

  it.each([
    ['another member', OTHER, GUILD],
    ['the same member in another server', USER, ELSEWHERE],
  ])('does nothing when %s clicks its button', async (_, userId, guildId) => {
    const answer = await interact(click(confirm), userId, guildId);

    expect(answer.content).toBe(said('core.data.delete.expired'));
    await expectNothingDone();
  });

  it('does nothing after 5 minutes', async () => {
    const age = (minutes: number) =>
      query(`UPDATE empirebot.privacy_request SET created_at = now() - make_interval(mins => $2) WHERE id = $1`, [
        requestId,
        minutes,
      ]);
    await age(5);

    const answer = await interact(click(confirm), USER);

    expect(answer.content).toBe(said('core.data.delete.expired'));
    await expectNothingDone();
    await age(0);
  });

  it('deletes what the contract says once confirmed, and a second click does nothing', async () => {
    const answer = await interact(click(confirm), USER);

    expect(answer.content).toBe(said('core.data.delete.started'));
    await erased(requestId);
    const pseudonym = `p:${createHmac('sha256', KEY).update(`${GUILD}:${USER}`).digest('hex')}`;
    expect(await left()).toEqual({
      // Still in the server: the id and roles stay.
      member: [{ locale: null, gender: null, left_at: null }],
      roles: [{ role_id: ROLE }],
      greetings: [],
      // A block is not escaped by deleting.
      block: [{ reason: 'reason-of-the-block' }],
      authored: [],
      verification: [],
      audit: [
        { actor_id: pseudonym, target_id: OTHER, reason: null },
        { actor_id: OTHER, target_id: pseudonym, reason: null },
      ],
    });
    expect(await tombstones()).toEqual([{ guild_id: GUILD, user_id: USER, scope: 'member' }]);

    const again = await interact(click(confirm), USER);

    expect(again.content).toBe(said('core.data.delete.expired'));
    expect(await tombstones()).toHaveLength(1);
    expect((await requests()).map(({ status }) => status)).toEqual(['done']);
  });

  it('leaves every other server and member as they were', async () => {
    expect(await others()).toEqual(before);
  });

  it('gives the same result a second time', async () => {
    const first = await left();
    const person = { guildId: GUILD, userId: USER };

    // The command has a cooldown of its own: the new request is made by the service, its button is clicked.
    const soon = await data.requestErase(person);
    const refused = await interact(click(confirm.replace(requestId, soon)), USER);
    expect(refused.content).toBe(translator.translate('en', 'core.data.delete.tooSoon', { minutes: 60 }));
    expect(await tombstones()).toHaveLength(1);
    await query(`UPDATE empirebot.privacy_request SET created_at = now() - interval '2 hours' WHERE status = 'done'`);

    const second = await data.requestErase(person);
    expect(await data.confirmErase(person, second)).toEqual({ status: 'confirmed' });
    await erased(second);

    expect(await left()).toEqual(first);
    expect(await others()).toEqual(before);
  });
});

describe('the purge job', () => {
  it('runs from its queue and removes what expired', async () => {
    await query(
      `UPDATE empirebot.member_block SET expires_at = now() - interval '1 minute'
        WHERE guild_id = $1 AND user_id = $2`,
      [GUILD, SECOND],
    );

    await jobs.send('core.purge', {});

    await vi.waitFor(
      async () =>
        expect(
          await query('SELECT 1 FROM empirebot.member_block WHERE guild_id = $1 AND user_id = $2', [GUILD, SECOND]),
        ).toEqual([]),
      { timeout: 20_000, interval: 100 },
    );
  });
});

describe('the logs of all of the above', () => {
  it('hold nothing exported or deleted, and no address of a file', () => {
    const all = lines.join('\n');
    for (const secret of [...REASONS, ATTACHMENT_URL, 'ephemeral-attachments', KEY, 'female', 'synthetic-token']) {
      expect(all).not.toContain(secret);
    }
    const events = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => String(entry['event'] ?? entry['msg']).startsWith('data.'));
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(JSON.stringify(event)).not.toContain(USER);
      expect(JSON.stringify(event)).not.toMatch(/p:[0-9a-f]{64}/);
    }
  });
});
