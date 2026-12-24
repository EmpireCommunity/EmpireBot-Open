// Change alerts against a real PostgreSQL: the triggers write the notices, whatever role made the change, and the
// service reads them with the rights of bot.
import {
  NO_MEMBER_DATA,
  type ModuleManifest,
} from '@empirecommunity/bot-contracts';
import type { Client } from '@empirecommunity/bot-db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createAuthorizer } from '../authorization/authorizer.js';
import { coreManifest } from '../manifest.js';
import type { Staff } from '../services/staff.js';
import { createTestDatabase, runMigrate, silentLogger, type TestDatabase } from '../testkit/database.testkit.js';
import type { AlertLine } from './classify.js';
import { type AlertService, type AlertTarget, createAlertService } from './service.js';

const GUILD = '1';
const OWNER = '10';
const MOD = '11';
const BOT = '13';
const MODS = '100';
const CHANNELS = ['200', '201', '202', '203', '204', '205', '206', '207', '208'];
const [FIRST, SECOND, THIRD] = CHANNELS as [string, string, string];
const MINUTE = 60_000;

const lab: ModuleManifest = {
  id: 'lab',
  data: NO_MEMBER_DATA,
  capabilities: [
    { key: 'lab.manage', sensitive: true },
    { key: 'lab.view', sensitive: false },
  ],
  settings: {
    version: 1,
    schema: z.object({ logChannelId: z.string().optional() }),
    defaults: {},
    upgrade: (data) => data as Record<string, unknown>,
    capability: 'lab.manage',
    announce: ['logChannelId'],
  },
};
const manifests = [coreManifest, lab];

const owner: Staff = { actor: { kind: 'member', userId: OWNER } };
const mod: Staff = { actor: { kind: 'member', userId: MOD } };

let database: TestDatabase;
let authorizer: ReturnType<typeof createAuthorizer>;
let alerts: AlertService;
let time = 0;

const sent: { to: AlertTarget; lines: readonly AlertLine[] }[] = [];
const unreachable = new Set<string>();
/** Every target asked, whether it took the message or not. */
const tried: string[] = [];
const logged: string[] = [];
/** The time limit of the last post of a test, ended by hand. */
let limit = new AbortController();
const limits: (AbortSignal | undefined)[] = [];
let whileSending: () => Promise<unknown> = async () => undefined;

const targetOf = (to: AlertTarget) => ('channelId' in to ? to.channelId : 'owner');
const linesTo = (target: string) => sent.filter(({ to }) => targetOf(to) === target).flatMap(({ lines }) => lines);
const keys = () => sent.flatMap(({ lines }) => lines.map(({ key }) => key));
const expired = () =>
  logged
    .map((line) => JSON.parse(line) as { event: string; count?: number })
    .filter(({ event }) => event === 'alerts.expired')
    .map(({ count }) => count);

async function query(sql: string, values: unknown[] = [], as: 'postgres' | 'empirebot_bot' = 'postgres') {
  const { rows } = await database.pool(as).query(sql, values);
  return rows as Record<string, unknown>[];
}
/** A change made past the bot, by another role. */
const outside = (sql: string, values: unknown[] = []) => query(sql, values);
const notices = async () => Number((await query('SELECT count(*) AS total FROM empirebot.change_notice'))[0]?.['total']);
const grants = (capability: string, from: number, to = from) =>
  outside(
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
     SELECT ${GUILD}, role, $1, 'allow' FROM generate_series($2::int, $3::int) AS role`,
    [capability, from, to],
  );
const age = (which: string) => query(`UPDATE empirebot.change_notice SET at = now() - interval '8 days' WHERE ${which}`);
const alertChannel = (channelId: string) =>
  query('INSERT INTO empirebot.guild_alert_channel (guild_id, channel_id) VALUES ($1, $2)', [GUILD, channelId]);
const move = (channelId: string | null, staff = mod) => alerts.setChannel({ guildId: GUILD, channelId, staff });

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  await query(`
    INSERT INTO empirebot.guild (id, name, owner_id) VALUES (${GUILD}, 'g', ${OWNER});
    INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at)
      VALUES (${GUILD}, 'fresh', now(), now() + interval '1 hour');
    INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions, managed) VALUES
      (${GUILD}, ${GUILD}, 'everyone', 0, 0, false), (${GUILD}, ${MODS}, 'mods', 5, 32, false);
    INSERT INTO empirebot.guild_channel (guild_id, channel_id, type, position, name)
      SELECT ${GUILD}, channel, 0, 0, 'c' FROM unnest(ARRAY[${CHANNELS.join()}]::bigint[]) AS channel;
    INSERT INTO empirebot.member (guild_id, user_id) VALUES (${GUILD}, ${OWNER}), (${GUILD}, ${MOD});
    INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES (${GUILD}, ${MOD}, ${MODS});
  `);
  const pool = database.pool('empirebot_bot');
  const logger = silentLogger(logged);
  authorizer = createAuthorizer({ pool, manifests, requireTwoFactor: false, botUserId: () => BOT, logger });
  alerts = createAlertService({
    pool,
    authorize: authorizer.authorize,
    manifests,
    logger,
    threshold: 3,
    windowMinutes: 10,
    now: () => time,
    postLimit: () => (limit = new AbortController()).signal,
    sender: {
      async send(_, to, lines, signal) {
        limits.push(signal);
        await whileSending();
        tried.push(targetOf(to));
        if (unreachable.has(targetOf(to))) throw Object.assign(new Error('Missing Access'), { code: 50001 });
        sent.push({ to, lines });
      },
    },
  });
});

afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

beforeEach(async () => {
  for (const table of ['permission_grant', 'guild_module', 'guild_setting', 'guild_alert_channel']) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  await query('DELETE FROM empirebot.change_notice');
  await query('UPDATE empirebot.guild SET left_at = NULL');
  // Past the window of the test before.
  time += 11 * MINUTE;
  sent.length = 0;
  tried.length = 0;
  logged.length = 0;
  unreachable.clear();
  limit = new AbortController();
  limits.length = 0;
  whileSending = async () => undefined;
});

describe('a change of settings', () => {
  const stored = async () => {
    await query(`INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data) VALUES (1, 'lab', 1, '{}')`);
    await query('DELETE FROM empirebot.change_notice');
  };

  it('announces an announced key however many others changed with it', async () => {
    await stored();
    // Their names sort before the announced one.
    await outside(
      `UPDATE empirebot.guild_setting SET data =
         (SELECT jsonb_object_agg('a' || n, n) FROM generate_series(10, 34) AS n) || '{"logChannelId": "5"}'`,
    );

    await alerts.deliver();

    expect(sent.flatMap(({ lines }) => lines)).toMatchObject([
      { key: 'core.alerts.setting', params: { module: 'lab', keys: 'logChannelId' } },
    ]);
  });

  it.each(['postgres', 'empirebot_bot'] as const)('of the schema version alone, written by %s', async (role) => {
    await stored();
    await query('UPDATE empirebot.guild_setting SET schema_version = 9', [], role);

    await alerts.deliver();

    expect(keys()).toEqual(['core.alerts.settingSchema.changed']);
    expect(await notices()).toBe(0);
  });

  it.each([
    ['postgres', ['core.alerts.settingVersion']],
    ['empirebot_bot', []],
  ] as const)('that rewrote it with no other key or version, written by %s', async (role, expected) => {
    await stored();
    await query('UPDATE empirebot.guild_setting SET revision = revision + 1', [], role);

    await alerts.deliver();

    expect(keys()).toEqual(expected);
    expect(await notices()).toBe(0);
  });

  it.each(['postgres', 'empirebot_bot'] as const)(
    'of the schema version with a key nobody announces, written by %s',
    async (role) => {
      await stored();
      await query(`UPDATE empirebot.guild_setting SET schema_version = 9, data = '{"color": "red"}'`, [], role);

      await alerts.deliver();

      expect(sent.flatMap(({ lines }) => lines)).toMatchObject([
        { key: 'core.alerts.settingSchema.changed', params: { module: 'lab', keys: 'color' } },
      ]);
    },
  );

  it('of a row removed and written again past the bot, whatever it holds', async () => {
    await stored();
    await outside('DELETE FROM empirebot.guild_setting');
    await outside(`INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data) VALUES (1, 'lab', 9, '{}')`);

    await alerts.deliver();

    expect(keys()).toEqual(['core.alerts.settingSchema.removed', 'core.alerts.settingSchema.added']);
  });
});

describe('a flood', () => {
  it('of ordinary changes does not stand in front of a sensitive one', async () => {
    await grants('lab.view', 1000, 2000);
    await grants('lab.manage', 1);

    await alerts.deliver();

    expect(sent.flatMap(({ lines }) => lines)).toMatchObject([{ params: { capability: 'lab.manage' } }]);
    expect(await notices()).toBe(0);
  });

  it('of made-up names does not either, and the summary counts all that waits', async () => {
    await outside(
      `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled)
       SELECT 1, 'made_' || n, false FROM generate_series(1, 1001) AS n`,
    );
    await grants('lab.manage', 1);

    await alerts.deliver();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.lines).toMatchObject([
      { key: 'core.alerts.summary', params: { count: 1002 } },
      ...[
        { key: 'core.alerts.summaryUnknown', params: { times: 1001 } },
        { key: 'core.alerts.summaryItem', params: { name: 'lab.manage', times: 1 } },
      ],
    ]);
    expect(await notices()).toBe(0);
  });

  it('keeps what is written while the summary is posted', async () => {
    await grants('lab.manage', 1, 4);
    whileSending = () => grants('lab.manage', 5);

    await alerts.deliver();

    expect(sent[0]?.lines[0]).toMatchObject({ params: { count: 4 } });
    expect(await notices()).toBe(1);
  });
});

describe('a summary that is slow to post', () => {
  it('survives the database ending its session meanwhile, and keeps the notices', async () => {
    await grants('lab.manage', 1, 4);
    const pool = database.pool('empirebot_bot');
    let held: Client | undefined;
    const hold = (client: Client) => (held = client);
    pool.on('acquire', hold);
    whileSending = async () => {
      // Once the client has heard of it: nothing listening then would end the process.
      const ended = new Promise((resolve) => held?.once('end', resolve));
      await query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                    WHERE datname = current_database() AND state = 'idle in transaction'`);
      await ended;
    };

    await alerts.deliver();
    pool.off('acquire', hold);

    expect(sent).toHaveLength(1);
    expect(await notices()).toBe(4);
    expect(logged.join()).toContain('alerts.failed');
  });

  it('is given up at a time limit of the channel and a fresh one of the owner, and keeps the notices', async () => {
    await alertChannel(FIRST);
    await grants('lab.manage', 1, 4);
    // Neither post ever ends.
    whileSending = () => {
      limit.abort();
      return new Promise(() => undefined);
    };

    await alerts.deliver();

    expect(limits.map((signal) => signal?.aborted)).toEqual([true, true]);
    expect(limits[1]).not.toBe(limits[0]);
    expect(await notices()).toBe(4);
    expect(logged.join()).toContain('alerts.owner_failed');
  });
});

describe('when nobody can be told', () => {
  it.each([
    ['one by one', 2],
    ['in a summary', 5],
  ])('keeps what is recent and drops what is past 7 days, counted, %s', async (_, total) => {
    unreachable.add('owner');
    await grants('lab.manage', 1, total);
    await age('id = (SELECT min(id) FROM empirebot.change_notice)');

    await alerts.deliver();

    expect(await notices()).toBe(total - 1);
    expect(expired()).toEqual([1]);
  });

  it('delivers an old notice that was never tried before it expires', async () => {
    await grants('lab.manage', 1);
    await age('true');

    await alerts.deliver();

    expect(keys()).toEqual(['core.alerts.grant.added']);
    expect(expired()).toEqual([]);
  });

  it('counts what expires of a server the bot left', async () => {
    await grants('lab.manage', 1, 2);
    await age('true');
    await query('UPDATE empirebot.guild SET left_at = now()');

    await alerts.deliver();

    expect(sent).toEqual([]);
    expect(await notices()).toBe(0);
    expect(expired()).toEqual([2]);
  });

  it('asks a channel that refuses only once in a window', async () => {
    await alertChannel(FIRST);
    unreachable.add(FIRST);
    await grants('lab.manage', 1, 2);
    await alerts.deliver();
    await grants('lab.manage', 3);
    await alerts.deliver();

    expect(tried.filter((target) => target === FIRST)).toHaveLength(1);
    expect(linesTo('owner')).toHaveLength(3);
  });

  it('is heard again as soon as a working channel is chosen', async () => {
    await alertChannel(FIRST);
    unreachable.add(FIRST).add('owner');
    await grants('lab.manage', 1);
    await alerts.deliver();
    expect(await notices()).toBe(1);

    await move(SECOND);
    await alerts.deliver();

    expect(linesTo(SECOND).map(({ key }) => key)).toEqual(['core.alerts.moved', 'core.alerts.grant.added']);
  });

  it('stays silent after a summary, whatever channel is chosen', async () => {
    await alertChannel(FIRST);
    await grants('lab.manage', 1, 4);
    await alerts.deliver();
    await grants('lab.manage', 5);

    await move(SECOND);
    await alerts.deliver();

    expect(linesTo(SECOND).map(({ key }) => key)).toEqual(['core.alerts.moved']);
    expect(await notices()).toBe(1);
  });
});

describe('moves of the alert channel', () => {
  it('are limited also when asked for together', async () => {
    const outcomes = await Promise.all(CHANNELS.slice(0, 8).map((channelId) => move(channelId)));

    expect(outcomes.filter(({ ok }) => ok)).toHaveLength(3);
    expect(outcomes.filter((outcome) => !outcome.ok)).toHaveLength(5);
  });

  it('are each told to the channel the one before set, when asked for together', async () => {
    await alertChannel(FIRST);

    await Promise.all([move(SECOND), move(THIRD)]);

    expect(linesTo(SECOND)).toMatchObject([{ params: { channel: SECOND } }, { params: { channel: THIRD } }]);
  });

  it('never hold the owner', async () => {
    for (const channelId of [FIRST, SECOND, THIRD]) await move(channelId);

    expect(await move(FIRST)).toEqual({ ok: false, reasonKey: 'errors.alerts_too_often' });
    expect(await move(FIRST, owner)).toMatchObject({ ok: true });
  });
});

describe('lost commands', () => {
  it('of a server the bot left are dropped untold', async () => {
    alerts.lost(GUILD, [{ commandKey: 'lab.lock', subjectType: 'role', subjectIds: ['5'] }]);
    await query('UPDATE empirebot.guild SET left_at = now()');
    await alerts.deliver();

    await query('UPDATE empirebot.guild SET left_at = NULL');
    await alerts.deliver();

    expect(sent).toEqual([]);
  });
});
