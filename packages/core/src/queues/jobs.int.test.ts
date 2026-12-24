import {
  NO_MEMBER_DATA,
  type ModuleManifest,
} from '@empirecommunity/bot-contracts';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';

import { createTestDatabase, runMigrate, silentLogger, type TestDatabase } from '../testkit/database.testkit.js';
import { botBossOptions, createJobs, JobFailure } from './jobs.js';

const manifest: ModuleManifest = {
  id: 'sample',
  data: NO_MEMBER_DATA,
  queues: [
    { name: 'sample.work', options: { deadLetter: 'sample.dead', retryLimit: 0 } },
    { name: 'sample.dead' },
    { name: 'sample.cron' },
  ],
};
const manifests = [manifest];

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { manifests });
});
afterAll(() => database.drop());

const owner = (sql: string, values?: unknown[]) => database.pool('postgres').query(sql, values);

const queueRows = async () =>
  (
    await owner(
      `SELECT name, retention_seconds, deletion_seconds, retry_limit, dead_letter, partition
         FROM empirebot_jobs.queue WHERE name LIKE 'sample.%' ORDER BY name`,
    )
  ).rows;

function botJobs(lines: string[] = []) {
  return createJobs({
    pool: database.pool('empirebot_bot'),
    manifests,
    logger: silentLogger(lines),
    pollingIntervalSeconds: 0.5,
  });
}

describe('queues against PostgreSQL', () => {
  it('are created by migrate with retention of 7 days at most', async () => {
    expect(await queueRows()).toMatchObject([
      { name: 'sample.cron', retention_seconds: 604800, deletion_seconds: 604800, partition: false },
      { name: 'sample.dead', retention_seconds: 604800, deletion_seconds: 604800 },
      { name: 'sample.work', dead_letter: 'sample.dead', retry_limit: 0 },
    ]);
  });

  it('are updated by a later run, back to the defaults when an option is removed', async () => {
    const changed = { id: 'sample', data: NO_MEMBER_DATA, queues: [{ name: 'sample.work', options: { retentionSeconds: 3600 } }] };

    await runMigrate(database, { manifests: [changed] });
    expect((await queueRows())[2]).toMatchObject({ retention_seconds: 3600, dead_letter: null, retry_limit: 2 });

    await runMigrate(database, { manifests });
    expect((await queueRows())[2]).toMatchObject({ retention_seconds: 604800, dead_letter: 'sample.dead' });
  });

  it('keep their policy: a change takes a new name', async () => {
    const changed = { id: 'sample', data: NO_MEMBER_DATA, queues: [{ name: 'sample.cron', options: { policy: 'singleton' as const } }] };

    await expect(runMigrate(database, { manifests: [changed] })).rejects.toMatchObject({
      code: 'queue_policy_changed',
    });
  });

  it('give bot exactly its rights, and web none', async () => {
    const { rows } = await owner(
      `SELECT DISTINCT privilege
         FROM pg_tables AS t, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']) AS privilege
        WHERE t.schemaname = 'empirebot_jobs'
          AND has_table_privilege('empirebot_bot', format('%I.%I', t.schemaname, t.tablename), privilege)
        ORDER BY 1`,
    );
    expect(rows.map((row) => row.privilege)).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);

    const schema = await owner(
      `SELECT has_schema_privilege('empirebot_bot', 'empirebot_jobs', 'CREATE') AS bot_creates,
              has_schema_privilege('empirebot_web', 'empirebot_jobs', 'USAGE') AS web_uses`,
    );
    expect(schema.rows[0]).toEqual({ bot_creates: false, web_uses: false });

    const functions = await owner(
      `SELECT proname, prosecdef, has_function_privilege('empirebot_bot', oid, 'EXECUTE') AS bot
         FROM pg_proc WHERE pronamespace = 'empirebot_jobs'::regnamespace`,
    );
    expect(functions.rows.some((row) => row.prosecdef)).toBe(false);
    expect(
      functions.rows
        .filter((row) => row.bot)
        .map((row) => row.proname)
        .sort(),
    ).toEqual(['create_queue', 'job_now']);

    await expect(
      database.pool('empirebot_bot').query('CREATE TABLE empirebot_jobs.own (id int)'),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      database.pool('empirebot_web').query('SELECT * FROM empirebot_jobs.queue'),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('cannot get a table of their own from bot', async () => {
    const boss = new PgBoss({ ...botBossOptions(database.pool('empirebot_bot')), supervise: false, schedule: false });
    boss.on('error', () => undefined);
    await boss.start();
    try {
      await expect(boss.createQueue('sample.partitioned', { partition: true })).rejects.toThrow(/permission denied/);
    } finally {
      await boss.stop({ close: false });
    }
    const { rows } = await owner("SELECT 1 FROM empirebot_jobs.queue WHERE name = 'sample.partitioned'");
    expect(rows).toEqual([]);
  });

  it('stop the boot of bot when one declared was not created', async () => {
    const jobs = createJobs({
      pool: database.pool('empirebot_bot'),
      manifests: [{ id: 'later', data: NO_MEMBER_DATA, queues: [{ name: 'later.work' }] }],
      logger: silentLogger(),
    });

    await expect(jobs.start()).rejects.toMatchObject({ code: 'missing_queue', context: { queues: ['later.work'] } });
    const { rows } = await owner("SELECT 1 FROM empirebot_jobs.queue WHERE name = 'later.work'");
    expect(rows).toEqual([]);
  });

  it('run, retire to the dead letter queue and keep only a code, with the rights of bot', async () => {
    const lines: string[] = [];
    const jobs = botJobs(lines);
    let seen = 0;
    let allSeen = () => {};
    const handled = new Promise<void>((resolve) => (allSeen = resolve));
    await jobs.start();
    try {
      const done = await jobs.send('sample.work', { guildId: '1' });
      const failed = await jobs.send('sample.work', { fail: true });
      const coded = await jobs.send('sample.work', { code: true });
      await jobs.work('sample.work', async ({ data }) => {
        seen += 1;
        if (seen === 3) allSeen();
        if (data['fail']) throw new Error('could not reach Someone Important');
        if (data['code']) throw new JobFailure('missing_permission');
      });

      // Stopping waits for the jobs in progress to be settled.
      await handled;
      await jobs.stop();

      const job = async (id: string | null) =>
        (await owner('SELECT state, output FROM empirebot_jobs.job WHERE id = $1', [id])).rows[0];
      expect(await job(done)).toEqual({ state: 'completed', output: null });
      expect(await job(failed)).toEqual({ state: 'failed', output: { code: 'handler_failed' } });
      expect(await job(coded)).toEqual({ state: 'failed', output: { code: 'missing_permission' } });
      const dead = await owner("SELECT source_output FROM empirebot_jobs.job WHERE name = 'sample.dead'");
      expect(dead.rows).toHaveLength(2);
      const stored = await owner('SELECT output::text, source_output::text FROM empirebot_jobs.job');
      expect(JSON.stringify(stored.rows)).not.toMatch(/Someone|stack|message/);
      expect(lines.join('')).not.toContain('Someone');
      expect(lines.join('')).not.toContain('jobs.error');
    } finally {
      await jobs.stop();
    }
  });

  it('are cleaned up by bot without a permission error or a temporary table', async () => {
    const errors: unknown[] = [];
    // The pass is run by hand: no timer of the library takes part.
    const boss = new PgBoss({ ...botBossOptions(database.pool('empirebot_bot')), supervise: false, schedule: false });
    boss.on('error', (error) => errors.push(error));
    await boss.start();
    try {
      // An ended job past its time, in a queue whose maintenance is due.
      const old = await boss.send('sample.dead', { guildId: '1' });
      await owner(
        `UPDATE empirebot_jobs.job SET state = 'completed', completed_on = now() - interval '8 days' WHERE id = $1`,
        [old],
      );
      await owner("UPDATE empirebot_jobs.queue SET maintain_on = NULL, monitor_on = NULL WHERE name = 'sample.dead'");

      await boss.supervise('sample.dead');

      const left = await owner('SELECT 1 FROM empirebot_jobs.job WHERE id = $1', [old]);
      expect(left.rows).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await boss.stop({ close: false });
    }
  });

  it('are sent with options, scheduled and unscheduled through the wrapper, with the rights of bot', async () => {
    const lines: string[] = [];
    const jobs = botJobs(lines);
    await jobs.start();
    try {
      const id = await jobs.send(
        'sample.work',
        { guildId: '1' },
        { startAfter: 3600, singletonKey: 'one', retryLimit: 1, expireInSeconds: 60, deleteAfterSeconds: 120 },
      );
      const sent = await owner(
        `SELECT data, state, singleton_key, retry_limit, expire_seconds, deletion_seconds,
                start_after > created_on + interval '59 minutes' AS delayed
           FROM empirebot_jobs.job WHERE id = $1`,
        [id],
      );
      expect(sent.rows[0]).toEqual({
        data: { guildId: '1' },
        state: 'created',
        singleton_key: 'one',
        retry_limit: 1,
        expire_seconds: 60,
        deletion_seconds: 120,
        delayed: true,
      });

      const schedules = async () =>
        (
          await owner(
            `SELECT key, cron, timezone, data, options FROM empirebot_jobs.schedule
              WHERE name = 'sample.cron' ORDER BY key`,
          )
        ).rows;
      await jobs.schedule('sample.cron', '0 3 * * *', { guildId: '1' }, { key: 'a', tz: 'America/Sao_Paulo' });
      await jobs.schedule('sample.cron', '0 4 * * *', { guildId: '2' }, { key: 'b', retentionSeconds: 3600 });
      expect(await schedules()).toMatchObject([
        { key: 'a', cron: '0 3 * * *', timezone: 'America/Sao_Paulo', data: { guildId: '1' } },
        { key: 'b', cron: '0 4 * * *', timezone: 'UTC', data: { guildId: '2' }, options: { retentionSeconds: 3600 } },
      ]);

      await jobs.unschedule('sample.cron', 'a');
      expect(await schedules()).toMatchObject([{ key: 'b' }]);
      await jobs.unschedule('sample.cron', 'b');
      expect(await schedules()).toEqual([]);
      expect(lines.join('')).not.toContain('jobs.error');
    } finally {
      await jobs.stop();
    }
  });

  it('fire a scheduled job with the rights of bot', async () => {
    const before = botJobs();
    await before.start();
    try {
      await before.schedule('sample.cron', '* * * * *', { guildId: '7' });
    } finally {
      await before.stop();
    }
    // As if the last pass and the last occurrence were long ago, so the pass made at start sends one at once.
    await owner('UPDATE empirebot_jobs.version SET cron_on = NULL');
    await owner("UPDATE empirebot_jobs.schedule SET sent_on = now() - interval '2 minutes' WHERE name = 'sample.cron'");

    const lines: string[] = [];
    const jobs = botJobs(lines);
    // Runs when the test times out too, which is how a schedule that never fires ends.
    onTestFinished(async () => {
      await jobs.unschedule('sample.cron');
      await jobs.stop();
    });
    let fire: (data: unknown) => void = () => {};
    const fired = new Promise<unknown>((resolve) => (fire = resolve));
    await jobs.start();
    await jobs.work('sample.cron', async ({ data }) => fire(data));

    expect(await fired).toEqual({ guildId: '7' });
    expect(lines.join('')).not.toContain('jobs.error');
  }, 10_000);

  it('refuse, through the wrapper, data with text, long retention and undeclared queues', async () => {
    const jobs = botJobs();
    await jobs.start();
    try {
      await expect(jobs.send('sample.work', { note: 'two words' })).rejects.toMatchObject({ code: 'invalid_job_data' });
      await expect(jobs.send('sample.work', {}, { retentionSeconds: 604801 })).rejects.toMatchObject({
        code: 'invalid_job_data',
      });
      await expect(jobs.send('sample.unknown', {})).rejects.toMatchObject({ code: 'missing_queue' });
      await expect(jobs.schedule('sample.cron', '0 0 * * *', { note: 'two words' })).rejects.toMatchObject({
        code: 'invalid_job_data',
      });
    } finally {
      await jobs.stop();
    }
  });
});
