// What becomes of the people in moderation cases: export, erase, departure and retention, on a real PostgreSQL with the
// rights of bot and a clock the test sets. It lives here because it joins the core's data service and the module's hooks.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { ModuleManifest } from '../../packages/contracts/src/index.js';
import { createDataService } from '../../packages/core/src/data/service.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { Secret } from '../../packages/core/src/secret.js';
import {
  collect,
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { moderationData } from '../../packages/modules/src/moderation/data.js';

const HERE = '1';
const THERE = '2';
const STAFF = '20';
const MEMBER = '10';
const OTHER = '11';
const DAY = 86_400_000;

const manifests: readonly ModuleManifest[] = [coreManifest, { id: 'moderation', data: moderationData }];
let database: TestDatabase;

const query = async (sql: string, values: unknown[] = []) =>
  (await database.pool('postgres').query(sql, values)).rows as Record<string, unknown>[];

const service = (now?: Date) =>
  createDataService({
    pool: database.pool('empirebot_bot'),
    manifests,
    pseudonymKey: new Secret('synthetic-key'.repeat(3)),
    tombstoneDays: 45,
    enqueueErase: async () => undefined,
    logger: silentLogger(),
    ...(now && { now: () => now }),
  });
const after = (days: number) => new Date(Date.now() + days * DAY);
const purge = (days = 0) => service(after(days)).purge();

async function erase(userId: string, guildId = HERE) {
  const data = service();
  const person = { guildId, userId };
  const requestId = await data.requestErase(person);
  expect(await data.confirmErase(person, requestId)).toMatchObject({ status: 'confirmed' });
  await data.runErase(requestId);
}

interface Case {
  readonly kind?: 'ban' | 'kick' | 'mute' | 'warn';
  readonly state?: 'pending' | 'applied' | 'failed' | 'unknown';
  readonly target?: string;
  readonly author?: string;
  readonly guildId?: string;
  /** Days ago. */
  readonly made?: number;
  /** Days ago; absent for one that is open. */
  readonly closed?: number;
  /** Days from now. */
  readonly ends?: number;
}

let numbers = 0;
async function add({ kind = 'kick', state = 'applied', target = MEMBER, author = STAFF, ...one }: Case = {}) {
  numbers += 1;
  await query(
    `INSERT INTO empirebot.moderation_case
       (guild_id, number, kind, target_id, author_id, reason, request_id, state, created_at, closed_at, ends_at)
     VALUES ($1, $2, $3, $4, $5, 'the reason', $10, $6, $7, $8, $9)`,
    [
      one.guildId ?? HERE,
      numbers,
      kind,
      target,
      author,
      state,
      after(-(one.made ?? 0)),
      one.closed === undefined ? null : after(-one.closed),
      one.ends === undefined ? null : after(one.ends),
      `request-${numbers}`,
    ],
  );
  return numbers;
}

const cases = (columns = 'number') =>
  query(`SELECT ${columns} FROM empirebot.moderation_case ORDER BY guild_id, number`);
const linkDays = async () =>
  (await cases('link_origin, link_ends_at')).map(({ link_origin: origin, link_ends_at: ends }) => [
    origin,
    ends === null ? null : Math.round(((ends as Date).getTime() - Date.now()) / DAY),
  ]);

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { manifests: [...manifests] });
  for (const guildId of [HERE, THERE]) {
    await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', 90)`, [guildId]);
  }
});
afterAll(() => database.drop());

beforeEach(async () => {
  for (const table of ['moderation_case', 'moderation_counter', 'member', 'privacy_request', 'deletion_tombstone']) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  numbers = 0;
  for (const guildId of [HERE, THERE]) {
    for (const userId of [MEMBER, STAFF]) {
      await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [guildId, userId]);
    }
  }
});

describe('an export', () => {
  const exported = async (userId: string) => {
    const outcome = await service().export({ guildId: HERE, userId }, 1024 * 1024);
    if (!outcome.ok) throw new Error('no export');
    return (await collect(outcome.files)).map(({ content }) => content).join('');
  };

  it('holds the person’s cases with no id of staff, and the cases they made with no id of the member', async () => {
    await add({ closed: 0 });
    await add({ target: OTHER, author: MEMBER, kind: 'warn', closed: 0 });

    const text = await exported(MEMBER);

    expect(text).toContain('casesYouMade');
    expect(text).toContain('the reason');
    for (const other of [`"${STAFF}"`, `"${OTHER}"`]) expect(text).not.toContain(other);
  });
});

describe('an erase', () => {
  it('keeps the person’s cases for a year from when it was asked, and no later run moves that', async () => {
    await add({ closed: 0 });
    await erase(MEMBER);
    expect(await linkDays()).toEqual([['erase', 365]]);

    // A tombstone applied again, or a second request: a later time.
    const db = database.pool('empirebot_bot');
    await moderationData.erase({ db, pseudonymOf: () => '' }, { guildId: HERE, userId: MEMBER }, after(30), db);

    expect(await linkDays()).toEqual([['erase', 365]]);
  });

  it('only marks the author of a case young enough to count, and removes it from the others', async () => {
    await add({ target: OTHER, made: 0, closed: 0 });
    await add({ target: OTHER, made: 2, closed: 2 });

    await erase(STAFF);

    expect(await cases('author_id, author_erased')).toEqual([
      { author_id: STAFF, author_erased: true },
      { author_id: null, author_erased: true },
    ]);
    await purge(0.9);
    expect(await cases('author_id')).toEqual([{ author_id: STAFF }, { author_id: null }]);
    await purge(1.1);
    expect(await cases('author_id')).toEqual([{ author_id: null }, { author_id: null }]);
  });

  it('removes who asked for an undo and the reason they wrote', async () => {
    await add({ target: OTHER, closed: 0 });
    await query(`UPDATE empirebot.moderation_case SET undo_by = $1, undo_reason = 'theirs'`, [MEMBER]);

    await erase(MEMBER);

    expect(await cases('undo_by, undo_reason')).toEqual([{ undo_by: null, undo_reason: null }]);
  });

  it('is of that server only', async () => {
    await add({ closed: 0 });
    await add({ guildId: THERE, closed: 0 });

    await erase(MEMBER);

    expect((await linkDays()).map(([origin]) => origin)).toEqual(['erase', null]);
  });
});

describe('the link of a member who left', () => {
  const leave = (userId = MEMBER) =>
    query('UPDATE empirebot.member SET left_at = now() WHERE guild_id = $1 AND user_id = $2', [HERE, userId]);
  const comeBack = () => query('UPDATE empirebot.member SET left_at = NULL');

  it('is set a year after they left, and cleared when they are back', async () => {
    await add({ closed: 0 });
    await leave();
    await purge();
    expect(await linkDays()).toEqual([['leave', 365]]);

    await comeBack();
    await purge();

    expect(await linkDays()).toEqual([[null, null]]);
  });

  it('is set before the core removes the member, however long ago they left', async () => {
    await add({ closed: 0 });
    await leave();

    await purge(40);

    expect((await linkDays()).map(([origin]) => origin)).toEqual(['leave']);
    expect(await query('SELECT 1 FROM empirebot.member WHERE guild_id = $1 AND user_id = $2', [HERE, MEMBER])).toEqual(
      [],
    );
  });

  it('never replaces the one of an erase, nor is cleared by a return', async () => {
    await add({ closed: 0 });
    await erase(MEMBER);
    // They are seen again, and then leave.
    await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
      HERE,
      MEMBER,
    ]);
    await leave();
    await purge();
    await comeBack();
    await purge();

    expect(await linkDays()).toEqual([['erase', 365]]);
  });
});

describe('what the daily purge removes', () => {
  it('is a case a year after it closed', async () => {
    await add({ closed: 0 });
    await add({ kind: 'warn', closed: 30 });

    await purge(340);

    expect(await cases()).toEqual([{ number: 1 }]);
  });

  it('is a case at its link end, but never a ban or mute in force, which goes once lifted', async () => {
    await add({ kind: 'ban' });
    await add({ kind: 'ban', target: OTHER, state: 'pending' });
    await add({ kind: 'mute', ends: 700 });
    await add({ kind: 'kick', closed: 0 });
    await erase(MEMBER);
    await query(`UPDATE empirebot.moderation_case SET link_ends_at = now(), link_origin = 'erase'`);

    await purge(1);
    expect(await cases()).toEqual([{ number: 1 }, { number: 2 }, { number: 3 }]);

    await query(`UPDATE empirebot.moderation_case SET closed_at = now(), closed_as = 'lifted' WHERE number = 1`);
    await purge(1);

    expect(await cases()).toEqual([{ number: 2 }, { number: 3 }]);
  });

  it('closes a mute whose end passed, and leaves a pending one to recovery', async () => {
    await add({ kind: 'mute', ends: 1 });
    await add({ kind: 'mute', target: OTHER, ends: 1, state: 'pending' });

    await purge(2);

    expect(await cases('closed_as')).toEqual([{ closed_as: 'expired' }, { closed_as: null }]);
  });
});

describe('a server', () => {
  it('has at most one ban and one mute in force for a member, a failed one aside', async () => {
    await add({ kind: 'ban', state: 'failed', closed: 0 });
    await add({ kind: 'ban' });
    await add({ kind: 'mute', ends: 1 });
    await add({ kind: 'ban', guildId: THERE });

    await expect(add({ kind: 'ban', state: 'pending' })).rejects.toMatchObject({ code: '23505' });
  });

  it('refuses a retention or a link of 0 or 3651 days', async () => {
    for (const column of ['case_retention_days', 'case_link_days']) {
      for (const days of [0, 3651]) {
        await expect(query(`UPDATE empirebot.retention_setting SET ${column} = $1`, [days])).rejects.toMatchObject({
          code: '23514',
        });
      }
    }
  });
});

// Last: the purge removes the server's own row.
describe('a server the bot left', () => {
  it('loses its cases and its counter, and no other one does', async () => {
    await add({ closed: 0 });
    await add({ guildId: THERE, closed: 0 });
    for (const guildId of [HERE, THERE]) {
      await query(`INSERT INTO empirebot.moderation_counter VALUES ($1, 9) ON CONFLICT DO NOTHING`, [guildId]);
    }
    // purge_audit reads the database's clock: the departure itself is dated back.
    await query('ALTER TABLE empirebot.guild DISABLE TRIGGER set_departure_dates');
    await query(
      `UPDATE empirebot.guild SET left_at = now() - interval '31 days', purge_after = now() - interval '1 day'
        WHERE id = $1`,
      [HERE],
    );
    await query('ALTER TABLE empirebot.guild ENABLE TRIGGER set_departure_dates');

    await purge();

    expect(await cases('guild_id')).toEqual([{ guild_id: THERE }]);
    expect(await query('SELECT guild_id FROM empirebot.moderation_counter')).toEqual([{ guild_id: THERE }]);
  });
});
