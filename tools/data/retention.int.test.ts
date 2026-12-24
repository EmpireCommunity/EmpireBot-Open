// The retention purge, the requests and the tombstones, on a real PostgreSQL with the rights of bot and a clock the
// test sets. It lives here because it joins the core, a module and the tombstone command of the bot.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installedManifests } from '../../apps/bot/src/modules.js';
import { runTombstones } from '../../apps/bot/src/tombstone-file.js';
import type { ModuleData, ModuleManifest } from '../../packages/contracts/src/index.js';
import { createDataService, type DataServiceOptions } from '../../packages/core/src/data/service.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { Secret } from '../../packages/core/src/secret.js';
import {
  collect,
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { createMirrorStore, databaseNow, sharedMigrations } from '../../packages/db/src/index.js';
import { sampleMigrations } from '../../packages/db/src/sample.js';

const HERE = '1';
const THERE = '2';
const MEMBER = '10';
const ANOTHER = '11';
const PERSON = { guildId: HERE, userId: MEMBER };
const DAY = 86_400_000;
const MAX_BYTES = 1024 * 1024;

const manifests: readonly ModuleManifest[] = [coreManifest, ...installedManifests];
const lines: string[] = [];
const databases: TestDatabase[] = [];
let database: TestDatabase;

async function open(): Promise<TestDatabase> {
  const created = await createTestDatabase();
  databases.push(created);
  await runMigrate(created, { series: [sharedMigrations, sampleMigrations], manifests: [...manifests] });
  return created;
}

async function query(sql: string, values: unknown[] = [], on = database) {
  const { rows } = await on.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

const queued: string[] = [];
function service(overrides: Partial<DataServiceOptions> = {}, on = database) {
  return createDataService({
    pool: on.pool('empirebot_bot'),
    manifests,
    pseudonymKey: new Secret('synthetic-key'.repeat(3)),
    tombstoneDays: 45,
    enqueueErase: async (requestId) => void queued.push(requestId),
    logger: silentLogger(lines),
    ...overrides,
  });
}

/** The installed manifests with one hook of the sample module replaced. */
const broken = (hook: keyof Omit<ModuleData, 'fields'>): readonly ModuleManifest[] =>
  manifests.map((manifest) =>
    manifest.id === 'sample'
      ? { ...manifest, data: { ...manifest.data, [hook]: () => Promise.reject(new Error('broken hook')) } }
      : manifest,
  );

/** The manifests with `meanwhile` run inside one hook, once the hook has done its work and before it commits. */
function during(moduleId: string, hook: 'purge' | 'eraseGuild', meanwhile: () => Promise<unknown>) {
  return manifests.map((manifest) => {
    if (manifest.id !== moduleId) return manifest;
    const real = manifest.data[hook] as (...args: unknown[]) => Promise<unknown>;
    const wrapped = async (...args: unknown[]) => {
      const result = await real(...args);
      await meanwhile();
      return result;
    };
    return { ...manifest, data: { ...manifest.data, [hook]: wrapped } };
  });
}

/** Until one statement of this database waits for a lock. */
const someoneWaits = () =>
  vi.waitFor(async () => {
    const waiting = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
    expect(await query(waiting)).toHaveLength(1);
  }, 4000);

/** Two servers, each with two members who left nothing out. */
async function seed(on = database) {
  for (const guildId of [HERE, THERE]) {
    await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', 90)`, [guildId], on);
    for (const userId of [MEMBER, ANOTHER]) {
      const both = [guildId, userId];
      await query(
        `INSERT INTO empirebot.member (guild_id, user_id, locale, gender) VALUES ($1, $2, 'en', 'male')`,
        both,
        on,
      );
      await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, 5)', both, on);
      // A fixed time: two databases seeded with this are compared.
      await query(
        `INSERT INTO empirebot.sample_greeting (guild_id, user_id, greeted_at) VALUES ($1, $2, '2026-01-01')`,
        both,
        on,
      );
      await query(
        `INSERT INTO empirebot.audit_event (guild_id, actor_kind, actor_id, action, outcome, reason)
         VALUES ($1, 'member', $2, 'test.action', 'success', 'a reason')`,
        both,
        on,
      );
    }
  }
}

beforeAll(async () => {
  database = await open();
});
afterAll(async () => {
  for (const one of databases) await one.drop();
});

beforeEach(async () => {
  for (const table of [
    'sample_greeting',
    'member_role',
    'member',
    'member_block',
    'staff_suspension',
    'guild_setting',
    'guild_module',
    'privacy_request',
    'deletion_tombstone',
    'staff_verification',
    'audit_event',
    'change_notice',
    'guild',
  ]) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  await query('UPDATE empirebot.retention_setting SET member_grace_days = 30');
  await seed();
  queued.length = 0;
  lines.length = 0;
});

const count = async (table: string, where = 'true', values: unknown[] = []) =>
  Number((await query(`SELECT count(*) AS n FROM empirebot.${table} WHERE ${where}`, values))[0]?.['n']);
const OF_MEMBER = `guild_id = ${HERE} AND user_id = ${MEMBER}`;

/** Everything about one server, to compare before and after. */
async function server(guildId: string, on = database) {
  const found: Record<string, unknown[]> = {};
  for (const table of ['member', 'member_role', 'sample_greeting', 'audit_event', 'member_block']) {
    found[table] = await query(
      `SELECT * FROM empirebot.${table} t WHERE guild_id = $1 ORDER BY to_jsonb(t)::text`,
      [guildId],
      on,
    );
  }
  return found;
}

describe('the member grace', () => {
  const LEFT = Date.parse('2026-01-01T00:00:00.000Z');
  const purgeAfter = (days: number, ms = 0) => service({ now: () => new Date(LEFT + days * DAY + ms) }).purge();

  beforeEach(async () => {
    await query(`UPDATE empirebot.member SET left_at = $1 WHERE ${OF_MEMBER}`, [new Date(LEFT)]);
    await query(`INSERT INTO empirebot.member_block (guild_id, user_id, reason) VALUES (${HERE}, ${MEMBER}, 'r')`);
    await query('INSERT INTO empirebot.staff_verification VALUES ($1, $2)', [MEMBER, new Date(LEFT + 29 * DAY)]);
  });

  it('keeps everything of a member until the grace has passed', async () => {
    const before = await server(HERE);

    await purgeAfter(30, -1000);

    expect(await server(HERE)).toEqual(before);
  });

  it('removes a member from then on, keeps an active block and the two-factor record, and no other member', async () => {
    const other = await server(THERE);

    await purgeAfter(30);
    await purgeAfter(30);

    for (const table of ['member', 'member_role', 'sample_greeting']) {
      expect(await count(table, OF_MEMBER)).toBe(0);
      expect(await count(table, `guild_id = ${HERE}`)).toBe(1);
    }
    expect(await count('member_block', OF_MEMBER)).toBe(1);
    expect(await count('staff_verification')).toBe(1);
    expect(await count('audit_event', `guild_id = ${HERE} AND (actor_id = '${MEMBER}' OR reason IS NULL)`)).toBe(1);
    expect(await count('audit_event', `actor_id LIKE 'p:%' AND reason IS NULL`)).toBe(1);
    expect(await server(THERE)).toEqual(other);
    // What retention removes is not replayed after a restore.
    expect(await count('deletion_tombstone')).toBe(0);
  });

  it('is the current one, also for who had already left', async () => {
    await purgeAfter(20);
    expect(await count('member', OF_MEMBER)).toBe(1);

    await query('UPDATE empirebot.retention_setting SET member_grace_days = 10');
    await purgeAfter(20);

    expect(await count('member', OF_MEMBER)).toBe(0);
  });
});

/** The database dates a departure itself; its trigger is off only while the test puts the dates in the past. */
async function departedLongAgo(guildId: string) {
  await query('ALTER TABLE empirebot.guild DISABLE TRIGGER set_departure_dates');
  try {
    await query(
      `UPDATE empirebot.guild SET left_at = now() - interval '31 days', purge_after = now() - interval '1 day'
        WHERE id = $1`,
      [guildId],
    );
  } finally {
    await query('ALTER TABLE empirebot.guild ENABLE TRIGGER set_departure_dates');
  }
}

const dueAt = async () =>
  ((await query('SELECT purge_after FROM empirebot.guild WHERE id = $1', [HERE]))[0]?.['purge_after'] as Date).getTime();

describe('the purge of a server the bot was removed from', () => {
  beforeEach(async () => {
    await query(`INSERT INTO empirebot.staff_suspension (guild_id, user_id) VALUES (${HERE}, ${MEMBER})`);
    await query(`INSERT INTO empirebot.member_block (guild_id, user_id, reason) VALUES (${HERE}, ${MEMBER}, 'r')`);
    await query(
      `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data) VALUES (${HERE}, 'core', 1, '{}')`,
    );
  });

  it('leaves it whole before its term', async () => {
    await departedLongAgo(HERE);
    const due = await dueAt();
    const before = await server(HERE);

    await service({ now: () => new Date(due - 1000) }).purge();

    expect(await server(HERE)).toEqual(before);
    expect(await count('guild')).toBe(2);
  });

  it('removes every row of it after its term, audit included, and nothing of another', async () => {
    await query(`INSERT INTO empirebot.deletion_tombstone (guild_id, user_id) VALUES (${HERE}, ${MEMBER})`);
    await departedLongAgo(HERE);
    const other = await server(THERE);

    await service().purge();
    await service().purge();

    const { rows } = await database.pool('postgres').query(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'empirebot' AND column_name = 'guild_id' AND table_name <> 'deletion_tombstone'`,
    );
    expect(rows.length).toBeGreaterThan(10);
    for (const { table_name: table } of rows) {
      expect({ table, left: await count(table as string, `guild_id = ${HERE}`) }).toEqual({ table, left: 0 });
    }
    expect(await count('guild', `id = ${HERE}`)).toBe(0);
    expect(await count('deletion_tombstone')).toBe(1);
    expect(await server(THERE)).toEqual(other);
  });

  it('removes nothing when the clock of the application is ahead of the database', async () => {
    await query('UPDATE empirebot.guild SET left_at = now() WHERE id = $1', [HERE]);
    const before = await server(HERE);

    await expect(service({ now: () => new Date(Date.now() + 31 * DAY) }).purge()).rejects.toMatchObject({
      code: '55000',
    });

    expect((await server(HERE))['audit_event']).toEqual(before['audit_event']);
    expect((await server(HERE))['member']).toEqual(before['member']);
    expect((await server(HERE))['sample_greeting']).toEqual(before['sample_greeting']);
    expect(await count('guild')).toBe(2);
  });

  it('removes nothing of it when a module fails', async () => {
    await departedLongAgo(HERE);
    const before = await server(HERE);
    // The core goes last: by the time it fails, the module has deleted.
    const failing = manifests.map((manifest) =>
      manifest.id === 'core'
        ? { ...manifest, data: { ...manifest.data, eraseGuild: () => Promise.reject(new Error('broken hook')) } }
        : manifest,
    );

    await expect(service({ manifests: failing }).purge()).rejects.toThrow('broken hook');

    expect(await server(HERE)).toEqual(before);
    expect(await count('guild')).toBe(2);
  });
});

describe('the daily purge', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

  it('removes by age what has passed its time, and keeps what has not', async () => {
    await query(
      `INSERT INTO empirebot.deletion_tombstone (guild_id, user_id, at) VALUES (1, 20, $1), (1, 21, $2)`,
      [daysAgo(46), daysAgo(44)],
    );
    await query('INSERT INTO empirebot.staff_verification VALUES (20, $1), (21, $2)', [daysAgo(31), daysAgo(29)]);
    await query(
      `INSERT INTO empirebot.member_block (guild_id, user_id, reason, expires_at)
       VALUES (1, 20, 'r', $1), (1, 21, 'r', $2), (1, 22, 'r', NULL)`,
      [daysAgo(1), daysAgo(-1)],
    );
    const request = (letter: string, kind: string, status: string, days: number) =>
      query(
        `INSERT INTO empirebot.privacy_request (id, guild_id, user_id, kind, status, created_at)
         VALUES ($1, 1, 20, $2, $3, $4)`,
        [letter.repeat(22), kind, status, daysAgo(days)],
      );
    await request('a', 'erase', 'awaiting_confirmation', 0.01);
    await request('b', 'export', 'pending', 0.1);
    await request('c', 'export', 'done', 366);
    await request('d', 'erase', 'pending', 366);
    await request('e', 'erase', 'done', 364);

    await service().purge();

    expect(await query('SELECT user_id FROM empirebot.deletion_tombstone')).toEqual([{ user_id: '21' }]);
    expect(await query('SELECT user_id FROM empirebot.staff_verification')).toEqual([{ user_id: '21' }]);
    expect(await query('SELECT user_id FROM empirebot.member_block ORDER BY 1')).toEqual([
      { user_id: '21' },
      { user_id: '22' },
    ]);
    expect(await query('SELECT left(id, 1) AS id, status FROM empirebot.privacy_request ORDER BY 1')).toEqual([
      { id: 'a', status: 'expired' },
      { id: 'b', status: 'expired' },
      // A confirmed deletion that has not run is never dropped, and is queued again.
      { id: 'd', status: 'pending' },
      { id: 'e', status: 'done' },
    ]);
    expect(queued).toEqual(['d'.repeat(22)]);
  });

  it('removes a backlog of members in batches that commit, so that a purge cut off keeps what it did', async () => {
    await query(
      `INSERT INTO empirebot.member (guild_id, user_id, left_at)
       SELECT ${HERE}, n, $1 FROM generate_series(1000, 1149) AS n`,
      [daysAgo(31)],
    );
    let batches = 0;
    const cut = during('core', 'purge', async () => {
      batches += 1;
      if (batches === 2) throw new Error('cut off');
    });

    await expect(service({ manifests: cut }).purge()).rejects.toThrow('cut off');
    expect(await count('member', 'left_at IS NOT NULL')).toBe(50);

    await service().purge();
    expect(await count('member', 'left_at IS NOT NULL')).toBe(0);
  });

  it('keeps the members while a module fails, and runs every other part', async () => {
    await query(`UPDATE empirebot.member SET left_at = $1 WHERE ${OF_MEMBER}`, [daysAgo(31)]);
    await query(
      `INSERT INTO empirebot.member_block (guild_id, user_id, reason, expires_at) VALUES (2, 20, 'r', $1)`,
      [daysAgo(1)],
    );

    await expect(service({ manifests: broken('purge') }).purge()).rejects.toThrow('broken hook');

    expect(await count('member', OF_MEMBER)).toBe(1);
    expect(await count('member_block')).toBe(0);
    expect(lines.join('')).toContain('data.purge_failed');
  });
});

describe('an export', () => {
  it('is given once an hour, and one that did not arrive does not count', async () => {
    const data = service();
    const first = await data.export(PERSON, MAX_BYTES);
    if (!first.ok) throw new Error('refused');

    // Still on its way: it counts.
    expect(await data.export(PERSON, MAX_BYTES)).toMatchObject({ ok: false });
    await data.exportDelivered(first.requestId, false);
    const second = await data.export(PERSON, MAX_BYTES);
    if (!second.ok) throw new Error('refused');
    await data.exportDelivered(second.requestId, true);

    const refused = await data.export(PERSON, MAX_BYTES);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.retryAfterSeconds).toBeGreaterThan(3500);
    // Of each member and server by itself.
    expect((await data.export({ guildId: THERE, userId: MEMBER }, MAX_BYTES)).ok).toBe(true);
    expect((await data.export({ guildId: HERE, userId: ANOTHER }, MAX_BYTES)).ok).toBe(true);
  });

  it('does not count when a module fails to give its part', async () => {
    const failing = await service({ manifests: broken('export') }).export(PERSON, MAX_BYTES);
    if (!failing.ok) throw new Error('refused');
    // The hook is asked as the files are: the failure comes with them, and the request no longer counts.
    await expect(collect(failing.files)).rejects.toThrow('broken hook');

    expect((await service().export(PERSON, MAX_BYTES)).ok).toBe(true);
  });

  it('makes the files of two members at once, and keeps a third waiting', async () => {
    let asked = 0;
    const counted = manifests.map((manifest) =>
      manifest.id === 'core'
        ? {
            ...manifest,
            data: {
              ...manifest.data,
              export: (...args: Parameters<ModuleData['export']>) => {
                asked += 1;
                return manifest.data.export(...args);
              },
            },
          }
        : manifest,
    );
    const data = service({ manifests: counted });
    const filesOf = async (userId: string) => {
      const outcome = await data.export({ guildId: HERE, userId }, MAX_BYTES);
      if (!outcome.ok) throw new Error('refused');
      return outcome.files[Symbol.asyncIterator]();
    };
    const [first, second, third] = await Promise.all([filesOf(MEMBER), filesOf(ANOTHER), filesOf('12')]);
    await first.next();
    await second.next();

    const waiting = third.next();
    await new Promise(setImmediate);
    expect(asked).toBe(2);
    await first.next();
    await waiting;

    expect(asked).toBe(3);
    await second.next();
    await third.next();
  });
});

describe('a confirmation', () => {
  it('is good for the member, the server and the request it was asked for, once', async () => {
    const data = service();
    const requestId = await data.requestErase(PERSON);

    const expired = { status: 'expired' };

    expect(await data.confirmErase({ guildId: THERE, userId: MEMBER }, requestId)).toEqual(expired);
    expect(await data.confirmErase({ guildId: HERE, userId: ANOTHER }, requestId)).toEqual(expired);
    expect(await data.confirmErase(PERSON, 'x'.repeat(22))).toEqual(expired);
    expect(await count('deletion_tombstone')).toBe(0);
    expect(queued).toEqual([]);

    expect(await data.confirmErase(PERSON, requestId)).toEqual({ status: 'confirmed' });
    expect(await data.confirmErase(PERSON, requestId)).toEqual(expired);
    expect(await count('deletion_tombstone')).toBe(1);
    expect(queued).toEqual([requestId]);
  });

  it('is refused while an earlier one waits and for an hour after it, of that member and server only', async () => {
    const data = service();
    const confirm = async (person = PERSON) => data.confirmErase(person, await data.requestErase(person));
    const first = await data.requestErase(PERSON);
    await data.confirmErase(PERSON, first);

    expect(await confirm()).toEqual({ status: 'pending' });
    // Still waiting, however old.
    await query(`UPDATE empirebot.privacy_request SET created_at = now() - interval '2 hours' WHERE id = $1`, [first]);
    expect(await confirm()).toEqual({ status: 'pending' });
    await query('UPDATE empirebot.privacy_request SET created_at = now() WHERE id = $1', [first]);
    await data.runErase(first);
    const refused = await confirm();

    expect(refused).toMatchObject({ status: 'too_soon' });
    expect(refused.status === 'too_soon' && refused.retryAfterSeconds).toBeGreaterThan(3500);
    expect(queued).toEqual([first]);
    expect(await count('deletion_tombstone')).toBe(1);
    expect(await confirm({ guildId: HERE, userId: ANOTHER })).toEqual({ status: 'confirmed' });
    expect(await confirm({ guildId: THERE, userId: MEMBER })).toEqual({ status: 'confirmed' });

    await query(`UPDATE empirebot.privacy_request SET created_at = now() - interval '61 minutes' WHERE id = $1`, [first]);
    expect(await confirm()).toEqual({ status: 'confirmed' });
  });

  it('expires by the clock of the database after 5 minutes', async () => {
    const data = service({ now: () => new Date(0) });
    const requestId = await data.requestErase(PERSON);
    await query(`UPDATE empirebot.privacy_request SET created_at = now() - interval '5 minutes'`);

    expect(await data.confirmErase(PERSON, requestId)).toEqual({ status: 'expired' });
    expect(await count('deletion_tombstone')).toBe(0);
  });
});

describe('a confirmed deletion', () => {
  async function confirmed(data = service()) {
    const requestId = await data.requestErase(PERSON);
    expect(await data.confirmErase(PERSON, requestId)).toEqual({ status: 'confirmed' });
    return requestId;
  }
  const status = async () => (await query('SELECT status FROM empirebot.privacy_request'))[0]?.['status'];

  it('stays open while a module fails, and finishes when tried again', async () => {
    const requestId = await confirmed();

    await expect(service({ manifests: broken('erase') }).runErase(requestId)).rejects.toThrow('broken hook');
    expect(await status()).toBe('pending');

    await service().runErase(requestId);

    expect(await status()).toBe('done');
    expect(await count('sample_greeting', OF_MEMBER)).toBe(0);
  });

  it('of someone who left takes the member row and an expired block, and keeps an active one', async () => {
    for (const userId of [MEMBER, ANOTHER]) {
      await query('UPDATE empirebot.member SET left_at = now() WHERE guild_id = $1 AND user_id = $2', [HERE, userId]);
    }
    await query(
      `INSERT INTO empirebot.member_block (guild_id, user_id, reason, expires_at)
       VALUES ($1, $2, 'r', now() - interval '1 minute'), ($1, $3, 'r', now() + interval '1 day')`,
      [HERE, MEMBER, ANOTHER],
    );

    for (const userId of [MEMBER, ANOTHER]) {
      const person = { guildId: HERE, userId };
      const data = service();
      const requestId = await data.requestErase(person);
      await data.confirmErase(person, requestId);
      await data.runErase(requestId);
    }

    expect(await count('member', `guild_id = ${HERE}`)).toBe(0);
    expect(await query('SELECT user_id FROM empirebot.member_block')).toEqual([{ user_id: ANOTHER }]);
  });

  it('gives each hook the time it was confirmed, the same when its tombstone is applied again', async () => {
    const times: string[] = [];
    const spy = manifests.map((manifest) =>
      manifest.id === 'sample'
        ? {
            ...manifest,
            data: {
              ...manifest.data,
              erase: async (...[, , at]: Parameters<ModuleData['erase']>) => {
                times.push(at.toISOString());
                return { deleted: 0, anonymized: 0 };
              },
            },
          }
        : manifest,
    );
    const data = service({ manifests: spy });
    const requestId = await confirmed(data);
    await query(`UPDATE empirebot.privacy_request SET updated_at = '2026-01-02T03:04:05.678Z'`);
    await query(`UPDATE empirebot.deletion_tombstone SET at = '2026-01-02T03:04:05.678Z'`);
    const written = await data.tombstones();
    await data.runErase(requestId);
    await query('DELETE FROM empirebot.deletion_tombstone');

    await data.applyTombstones(written);

    expect(times).toEqual(['2026-01-02T03:04:05.678Z', '2026-01-02T03:04:05.678Z']);
  });

  it('that could not be queued is queued again later', async () => {
    const lost = vi.fn(() => Promise.reject(new Error('no queue')));
    const requestId = await confirmed(service({ enqueueErase: lost }));
    expect(lost).toHaveBeenCalledOnce();
    expect(await status()).toBe('pending');

    await service().resumeErases();

    expect(queued).toEqual([requestId]);
  });

  it('is done again on a restored older backup by applying the tombstones', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'tombstones-'));
    const file = path.join(folder, 'tombstones.json');
    try {
      const data = service();
      await data.runErase(await confirmed(data));
      const options = { retentionDays: 45, now: () => databaseNow(database.pool('postgres')) };
      expect(await runTombstones(data, { command: 'export', file }, options)).toBe(1);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const written = await data.tombstones();

      // The backup: the same database as before the deletion, with neither the request nor the tombstone.
      const backup = await open();
      await seed(backup);
      const restored = service({}, backup);
      const state = async (on: TestDatabase) => {
        const found = await server(HERE, on);
        // Ids and times are of the run that wrote them.
        return Object.fromEntries(
          Object.entries(found).map(([table, rows]) => [
            table,
            (rows as Record<string, unknown>[]).map((row) => JSON.stringify({ ...row, id: undefined, at: undefined })).sort(),
          ]),
        );
      };

      await runTombstones(restored, { command: 'apply', file }, options);
      // What the member does afterwards is not deleted again: the database now holds the tombstone.
      await query('UPDATE empirebot.member SET locale = $3 WHERE guild_id = $1 AND user_id = $2', [HERE, MEMBER, 'en'], backup);
      await runTombstones(restored, { command: 'apply', file }, options);
      expect(
        await query('SELECT locale FROM empirebot.member WHERE guild_id = $1 AND user_id = $2', [HERE, MEMBER], backup),
      ).toEqual([{ locale: 'en' }]);
      await query('UPDATE empirebot.member SET locale = NULL WHERE guild_id = $1 AND user_id = $2', [HERE, MEMBER], backup);

      expect(await state(backup)).toEqual(await state(database));
      expect((await server(HERE, backup))['sample_greeting']).toHaveLength(1);
      expect(await restored.tombstones()).toEqual(written);
      expect(await server(THERE, backup)).toMatchObject({ sample_greeting: [{}, {}] });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('two requests of one member at once', () => {
  it('give one export, and refuse the other', async () => {
    const data = service();

    const outcomes = await Promise.all([data.export(PERSON, MAX_BYTES), data.export(PERSON, MAX_BYTES)]);

    expect(outcomes.map(({ ok }) => ok).sort()).toEqual([false, true]);
    expect(await count('privacy_request', `kind = 'export'`)).toBe(1);
  });

  it('confirm one deletion when the button is pressed twice', async () => {
    const data = service();
    const requestId = await data.requestErase(PERSON);

    const outcomes = await Promise.all([data.confirmErase(PERSON, requestId), data.confirmErase(PERSON, requestId)]);

    expect(outcomes.map(({ status }) => status).sort()).toEqual(['confirmed', 'expired']);
    expect(await count('deletion_tombstone')).toBe(1);
    expect(queued).toEqual([requestId]);
  });

  it('leave one button to confirm when both ask to delete', async () => {
    const data = service();

    const requests = await Promise.all([data.requestErase(PERSON), data.requestErase(PERSON)]);
    const outcomes = await Promise.all(requests.map((requestId) => data.confirmErase(PERSON, requestId)));

    expect(outcomes.map(({ status }) => status).sort()).toEqual(['confirmed', 'expired']);
    expect(await count('deletion_tombstone')).toBe(1);
  });
});

describe('a purge while the mirror is written', () => {
  const mirror = () => createMirrorStore(database.pool('empirebot_bot'));

  it('keeps a member whom the sync lists again while they are being removed', async () => {
    await query(`UPDATE empirebot.member SET left_at = now() - interval '31 days' WHERE ${OF_MEMBER}`);
    let sync: Promise<unknown> | undefined;
    const listed = [MEMBER, ANOTHER].map((userId) => ({ userId, joinedAt: null, roleIds: ['5'] }));
    const rejoins = during('core', 'purge', async () => {
      if (sync) return;
      sync = mirror().saveMemberList(HERE, listed);
      await someoneWaits();
    });

    await service({ manifests: rejoins }).purge();
    await sync;

    // Back as a new member: present, with their role, and nothing of what was removed.
    expect(await query(`SELECT locale, left_at FROM empirebot.member WHERE ${OF_MEMBER}`)).toEqual([
      { locale: null, left_at: null },
    ]);
    expect(await count('member_role', OF_MEMBER)).toBe(1);
    expect(await count('sample_greeting', OF_MEMBER)).toBe(0);
  });

  it('lets a server come back: empty when it was being removed, whole when it was still waiting', async () => {
    await departedLongAgo(HERE);
    await departedLongAgo(THERE);
    const waiting = await server(THERE);
    const role = { roleId: '5', name: 'r', position: 1, permissions: '0', managed: false };
    const back = (guildId: string) =>
      mirror().saveGuild({ guildId, name: 'g', ownerId: '90', joinedAt: null, roles: [role], channels: [] });
    let returned: Promise<unknown> | undefined;
    // Inside the purge of HERE: THERE returns at once, HERE has to wait for that purge to end.
    const returns = during('sample', 'eraseGuild', async () => {
      if (returned) return;
      await back(THERE);
      returned = back(HERE);
      await someoneWaits();
    });

    await service({ manifests: returns }).purge();
    await returned;

    expect(await query('SELECT id, left_at, purge_after FROM empirebot.guild ORDER BY id')).toEqual([
      { id: HERE, left_at: null, purge_after: null },
      { id: THERE, left_at: null, purge_after: null },
    ]);
    expect(await count('member', `guild_id = ${HERE}`)).toBe(0);
    expect(await count('sample_greeting', `guild_id = ${HERE}`)).toBe(0);
    expect(await server(THERE)).toEqual(waiting);
  });
});
