// The alert of a suspension against a real PostgreSQL with the rights of bot: where it goes, and until when it is tried.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { coreManifest } from '../manifest.js';
import { createTestDatabase, runMigrate, silentLogger, type TestDatabase } from '../testkit/database.testkit.js';
import type { AlertLine } from './classify.js';
import { createAlertService, type AlertTarget } from './service.js';

const GUILD = '1';
const OWNER = '10';
const MOD = '11';
const CHANNEL = '200';
const MINUTE = 60_000;

let database: TestDatabase;
let time = 0;
const tried: string[] = [];
const sent: { to: string; line: AlertLine }[] = [];
/** The Discord code each target fails with. */
const failing = new Map<string, number>();

const query = async (sql: string, values: unknown[] = []) =>
  (await database.pool('postgres').query(sql, values)).rows as Record<string, unknown>[];
const announced = async () =>
  (await query('SELECT announced_at FROM empirebot.staff_suspension')).map((row) => row['announced_at'] !== null);
const suspend = (userId = MOD) =>
  query('INSERT INTO empirebot.staff_suspension (guild_id, user_id) VALUES ($1, $2)', [GUILD, userId]);
const channel = () =>
  query('INSERT INTO empirebot.guild_alert_channel (guild_id, channel_id) VALUES ($1, $2)', [GUILD, CHANNEL]);

/** A service of its own, as after a start of the process. */
const service = () =>
  createAlertService({
    pool: database.pool('empirebot_bot'),
    authorize: async () => ({ allowed: true }),
    manifests: [coreManifest],
    logger: silentLogger(),
    threshold: 3,
    windowMinutes: 10,
    now: () => time,
    sender: {
      async send(_, to: AlertTarget, lines) {
        const target = 'channelId' in to ? to.channelId : 'owner';
        tried.push(target);
        const code = failing.get(target);
        if (code !== undefined) throw Object.assign(new Error('refused'), { code });
        sent.push(...lines.map((line) => ({ to: target, line })));
      },
    },
  });

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', $2)`, [GUILD, OWNER]);
  await query(`INSERT INTO empirebot.guild_channel (guild_id, channel_id, type, position, name)
               VALUES (1, 200, 0, 0, 'c')`);
});
afterAll(() => database.drop());

beforeEach(async () => {
  await query('DELETE FROM empirebot.staff_suspension');
  await query('DELETE FROM empirebot.guild_alert_channel');
  await query('UPDATE empirebot.guild SET left_at = NULL');
  tried.length = 0;
  sent.length = 0;
  failing.clear();
  time = 0;
});

describe('the alert of a suspension', () => {
  const line = { key: 'core.alerts.suspended', params: { member: MOD } };

  it('goes to the channel and to the owner, once, with ids only', async () => {
    await channel();
    await suspend();
    const alerts = service();

    await alerts.deliver();
    time += 11 * MINUTE;
    await alerts.deliver();

    expect(sent).toEqual([
      { to: CHANNEL, line },
      { to: 'owner', line },
    ]);
    expect(await announced()).toEqual([true]);
  });

  it('says of the owner that they are not suspended', async () => {
    await suspend(OWNER);

    await service().deliver();

    expect(sent).toEqual([{ to: 'owner', line: { key: 'core.alerts.ownerLimited', params: { member: OWNER } } }]);
  });

  it('is tried once per window until the owner’s arrives, the channel’s only once', async () => {
    await channel();
    await suspend();
    failing.set('owner', 40003);
    const alerts = service();

    await alerts.deliver();
    time += 9 * MINUTE;
    await alerts.deliver();
    expect(tried).toEqual([CHANNEL, 'owner']);
    expect(await announced()).toEqual([false]);

    failing.clear();
    time += 2 * MINUTE;
    await alerts.deliver();

    expect(tried).toEqual([CHANNEL, 'owner', 'owner']);
    expect(await announced()).toEqual([true]);
  });

  it.each([50007, 50278])('ends when Discord refuses the owner’s with %i and the channel’s arrived', async (code) => {
    await channel();
    await suspend();
    failing.set('owner', code);

    await service().deliver();

    expect(await announced()).toEqual([true]);
  });

  it('goes on while neither arrives, or the owner refuses it and there is no channel', async () => {
    await suspend();
    failing.set('owner', 50007);
    const alerts = service();

    await alerts.deliver();
    await channel();
    failing.set(CHANNEL, 50013);
    time += 11 * MINUTE;
    await alerts.deliver();

    expect(await announced()).toEqual([false]);
    expect(tried).toEqual(['owner', CHANNEL, 'owner']);
  });

  it('is sent after a restart of the process when it was not done', async () => {
    await suspend();
    failing.set('owner', 40003);
    await service().deliver();
    failing.clear();

    await service().deliver();

    expect(sent).toEqual([{ to: 'owner', line }]);
    expect(await announced()).toEqual([true]);
  });

  it.each(['SELECT', 'UPDATE'])('waits, without failing the round, while the database refuses %s', async (right) => {
    await suspend();
    await query(`REVOKE ${right} ON empirebot.staff_suspension FROM empirebot_bot`);
    try {
      await service().deliver();
    } finally {
      await query(`GRANT ${right} ON empirebot.staff_suspension TO empirebot_bot`);
    }

    expect(await announced()).toEqual([false]);
  });

  it.each([
    ['that was lifted', 'UPDATE empirebot.staff_suspension SET lifted_at = now()'],
    ['of a server the bot left', 'UPDATE empirebot.guild SET left_at = now()'],
  ])('is not sent for one %s', async (_, change) => {
    await suspend();
    await query(change);

    await service().deliver();

    expect(tried).toEqual([]);
  });
});
