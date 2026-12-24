// What moderation tells staff about temporary bans, against a real PostgreSQL with the rights of bot: where it goes,
// how much of it, and apart from the change alerts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { StaffNotice } from '@empirecommunity/bot-contracts';

import { coreManifest } from '../manifest.js';
import { createTestDatabase, runMigrate, silentLogger, type TestDatabase } from '../testkit/database.testkit.js';
import type { AlertLine } from './classify.js';
import { createAlertService, type AlertTarget } from './service.js';

const GUILD = '1';
const OWNER = '10';
const CHANNEL = '200';
const MINUTE = 60_000;

let database: TestDatabase;
let time = 0;
const tried: string[] = [];
const sent: { to: string; lines: readonly AlertLine[] }[] = [];
/** What each target fails with. */
const failing = new Map<string, { code?: number; status?: number }>();
/** What waits for its time, run by hand. */
const waiting: { run: () => Promise<unknown>; ms: number }[] = [];
const elapse = async () => {
  for (const { run } of waiting.splice(0)) await run();
};

const query = async (sql: string, values: unknown[] = []) =>
  (await database.pool('postgres').query(sql, values)).rows as Record<string, unknown>[];
const channel = () =>
  query('INSERT INTO empirebot.guild_alert_channel (guild_id, channel_id) VALUES ($1, $2)', [GUILD, CHANNEL]);

const service = () =>
  createAlertService({
    pool: database.pool('empirebot_bot'),
    authorize: async () => ({ allowed: true }),
    manifests: [coreManifest],
    logger: silentLogger(),
    threshold: 3,
    windowMinutes: 10,
    now: () => time,
    schedule: (run, ms) => void waiting.push({ run, ms }),
    sender: {
      async send(_, to: AlertTarget, lines) {
        const target = 'channelId' in to ? to.channelId : 'owner';
        tried.push(target);
        const failure = failing.get(target);
        if (failure) throw Object.assign(new Error('failed'), failure);
        sent.push({ to: target, lines });
      },
    },
  });

const notices = (count: number): StaffNotice[] =>
  Array.from({ length: count }, (_, at) => ({ problem: 'not_lifted', number: at + 1, memberId: '40' }));
const channelRefuses = { status: 403, code: 50013 };
const ownerRefuses = { status: 403, code: 50007 };

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', $2)`, [GUILD, OWNER]);
  await query(`INSERT INTO empirebot.guild_channel (guild_id, channel_id, type, position, name)
               VALUES (1, 200, 0, 0, 'c')`);
});
afterAll(() => database.drop());

beforeEach(async () => {
  await query('DELETE FROM empirebot.guild_alert_channel');
  await query('DELETE FROM empirebot.change_notice');
  tried.length = 0;
  sent.length = 0;
  failing.clear();
  waiting.length = 0;
  time = 0;
});

describe('what staff are told about temporary bans', () => {
  it('goes to the channel, or to the owner when there is none or it fails', async () => {
    await channel();
    const { staffNotices } = service();

    expect(await staffNotices.tell(GUILD, notices(1))).toBe(true);
    failing.set(CHANNEL, { status: 500 });
    expect(await staffNotices.tell(GUILD, notices(1))).toBe(true);

    expect(sent.map(({ to }) => to)).toEqual([CHANNEL, 'owner']);
    expect(sent[0]?.lines).toEqual([{ key: 'moderation.alerts.not_lifted', params: { number: 1, member: '40' } }]);
  });

  it('does not ask a channel that refused again in the same window', async () => {
    await channel();
    failing.set(CHANNEL, channelRefuses);
    const { staffNotices } = service();

    await staffNotices.tell(GUILD, notices(1));
    await staffNotices.tell(GUILD, notices(1));

    expect(tried).toEqual([CHANNEL, 'owner', 'owner']);
  });

  it.each([
    [channelRefuses, ownerRefuses],
    [{ status: 404, code: 10003 }, { status: 403, code: 50278 }],
  ])('counts as told when Discord refuses both: %o and %o', async (byChannel, byOwner) => {
    await channel();
    failing.set(CHANNEL, byChannel).set('owner', byOwner);

    expect(await service().staffNotices.tell(GUILD, notices(1))).toBe(true);
    // Also with no channel set.
    await query('DELETE FROM empirebot.guild_alert_channel');
    expect(await service().staffNotices.tell(GUILD, notices(1))).toBe(true);
  });

  it('is tried once a window while it fails for now', async () => {
    failing.set('owner', { status: 500 });
    const { staffNotices } = service();

    expect(await staffNotices.tell(GUILD, notices(1))).toBe(false);
    time += 9 * MINUTE;
    expect(await staffNotices.tell(GUILD, notices(1))).toBe(false);
    expect(tried).toHaveLength(1);
    time += 2 * MINUTE;
    failing.clear();
    expect(await staffNotices.tell(GUILD, notices(1))).toBe(true);
  });

  it('gives at most 20 lines in a window, then a count', async () => {
    const { staffNotices } = service();

    expect(await staffNotices.tell(GUILD, notices(100))).toBe(true);
    expect(await staffNotices.tell(GUILD, notices(2))).toBe(true);
    time += 11 * MINUTE;
    await staffNotices.tell(GUILD, notices(1));

    expect(sent.map(({ lines }) => lines.length)).toEqual([21, 1, 1]);
    expect(sent[0]?.lines.at(-1)).toEqual({ key: 'moderation.alerts.more', params: { count: 80 } });
    expect(sent[1]?.lines).toEqual([{ key: 'moderation.alerts.more', params: { count: 2 } }]);
  });

  it('tells one line to the channel or the owner, and says whether to try again', async () => {
    await channel();
    const { tell } = service();
    const line = { key: 'roles.alerts.unsafe', params: { role: '100' } };

    expect(await tell(GUILD, line)).toBe(true);
    // The owner's failure is for now: the channel that refused is no reason to give up.
    failing.set(CHANNEL, channelRefuses).set('owner', { status: 500 });
    expect(await tell(GUILD, line)).toBe(false);
    failing.set('owner', ownerRefuses);
    expect(await tell(GUILD, line)).toBe(true);
    // A server the bot does not know has nobody to tell yet.
    expect(await tell('999', line)).toBe(false);

    expect(sent).toEqual([{ to: CHANNEL, lines: [line] }]);
  });

  it('leaves a change of grants posted alone in the same window', async () => {
    const alerts = service();
    await alerts.staffNotices.tell(GUILD, notices(30));
    sent.length = 0;
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
       VALUES ($1, 100, 'core.permissions.manage', 'allow')`,
      [GUILD],
    );

    await alerts.deliver();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.lines).toHaveLength(1);
    expect(sent[0]?.lines[0]?.key).not.toContain('summary');
  });
});

describe('what staff are told about rules', () => {
  const punished: StaffNotice[] = [{ problem: 'punished_mute', rule: 'lab.flood', number: 1, memberId: '40' }];
  const punish = async (staffNotices: { tell: (guild: string, told: StaffNotice[]) => Promise<boolean> }, count: number) => {
    for (let index = 0; index < count; index += 1) await staffNotices.tell(GUILD, punished);
  };

  it('gathers punishments into one message, and past the lines of a window says once how many more', async () => {
    await channel();
    const { staffNotices } = service();

    await punish(staffNotices, 25);
    expect([sent, waiting.map(({ ms }) => ms)]).toEqual([[], [10_000]]);
    await elapse();
    expect(sent.map(({ lines }) => lines.length)).toEqual([21]);
    expect(sent[0]?.lines.at(-1)).toEqual({ key: 'moderation.alerts.more_actions', params: { count: 5 } });

    // Nothing more in this window: what comes waits for the next.
    await punish(staffNotices, 3);
    await elapse();
    expect([sent.length, waiting.map(({ ms }) => ms)]).toEqual([1, [10 * MINUTE]]);
    time = 10 * MINUTE;
    await elapse();
    expect(sent.map(({ lines }) => lines.length)).toEqual([21, 3]);
  });

  it('tells apart, and at once, that bans stopped and that a limit was reached, however many lines rules used', async () => {
    await channel();
    const { staffNotices } = service();
    await punish(staffNotices, 25);
    await elapse();
    tried.length = 0;

    await staffNotices.tell(GUILD, [{ problem: 'over_limit', rule: 'lab.flood', memberId: '40' }]);
    await staffNotices.tell(GUILD, [{ problem: 'bans_stopped', rule: 'lab.bait' }]);

    expect(sent.slice(1).map(({ lines }) => lines.map(({ key }) => key))).toEqual([
      ['moderation.alerts.over_limit'],
      ['moderation.alerts.bans_stopped'],
      ['moderation.alerts.bans_stopped'],
    ]);
    // Only that bans stopped goes to the owner too.
    expect(tried).toEqual([CHANNEL, CHANNEL, 'owner']);
  });

  it('keeps what did not arrive for the next window, without a line for each', async () => {
    await channel();
    failing.set(CHANNEL, { status: 500 });
    failing.set('owner', { status: 500 });
    const { staffNotices } = service();
    await punish(staffNotices, 45);
    await elapse();
    expect(sent).toEqual([]);

    failing.clear();
    time = 10 * MINUTE;
    await elapse();

    expect(sent.map(({ lines }) => lines.length)).toEqual([21]);
    expect(sent[0]?.lines.at(-1)).toEqual({ key: 'moderation.alerts.more_actions', params: { count: 25 } });
  });

  it('keeps the lines of rules apart from those of bans that were not lifted', async () => {
    await channel();
    const { staffNotices } = service();
    await punish(staffNotices, 25);
    await elapse();

    await staffNotices.tell(GUILD, notices(1));

    expect(sent.at(-1)?.lines).toEqual([{ key: 'moderation.alerts.not_lifted', params: { number: 1, member: '40' } }]);
  });
});
