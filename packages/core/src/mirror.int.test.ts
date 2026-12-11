import { markMirrorStale } from '@empirecommunity/bot-db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestDatabase, runMigrate, type TestDatabase } from './testkit/database.testkit.js';

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  await database.pool('postgres').query(`
    INSERT INTO empirebot.guild (id, name, owner_id) VALUES (1, 'a', 10), (2, 'b', 10);
    INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at, fresh_at)
    VALUES (1, 'fresh', now(), now(), now()), (2, 'syncing', NULL, now(), NULL)`);
});
afterAll(() => database.drop());

const rows = async () => {
  const result = await database
    .pool('postgres')
    .query('SELECT state, synced_at, heartbeat_at, fresh_at FROM empirebot.guild_sync ORDER BY guild_id');
  return result.rows as Record<string, unknown>[];
};

describe('mirror after a new gateway session', () => {
  it('makes every server stale, with the rights of bot, and keeps the times', async () => {
    const before = await rows();

    await markMirrorStale(database.pool('empirebot_bot'));

    expect(await rows()).toEqual(before.map((row) => ({ ...row, state: 'stale' })));
  });
});

describe('departure dates of a server', () => {
  const bot = () => database.pool('empirebot_bot');
  const dates = async (id: number) => {
    const result = await database.pool('postgres').query(
      `SELECT left_at > now() - interval '1 minute' AS left_now, purge_after - left_at AS grace,
              left_at, purge_after FROM empirebot.guild WHERE id = $1`,
      [id],
    );
    return result.rows[0] as { left_now: boolean | null; grace: { days?: number } | null; left_at: Date | null };
  };

  it('are set by the database, whatever bot sends', async () => {
    await bot().query("INSERT INTO empirebot.guild (id, name, owner_id, left_at) VALUES (3, 'c', 10, '2000-01-01')");
    expect(await dates(3)).toMatchObject({ left_now: true, grace: { days: 30 } });

    await bot().query('UPDATE empirebot.guild SET left_at = NULL WHERE id = 3');
    expect(await dates(3)).toMatchObject({ left_at: null, purge_after: null });

    await bot().query("UPDATE empirebot.guild SET left_at = '2000-01-01' WHERE id = 3");
    const left = await dates(3);
    expect(left).toMatchObject({ left_now: true, grace: { days: 30 } });

    // While the server stays left, neither date moves.
    await bot().query("UPDATE empirebot.guild SET left_at = '2000-01-01' WHERE id = 3");
    expect(await dates(3)).toEqual(left);
  });

  it.each([
    "UPDATE empirebot.guild SET purge_after = now() WHERE id = 1",
    "INSERT INTO empirebot.guild (id, name, owner_id, purge_after) VALUES (4, 'd', 10, now())",
    'UPDATE empirebot.retention_setting SET member_grace_days = 1',
    'DELETE FROM empirebot.retention_setting',
    'INSERT INTO empirebot.retention_setting (only_row, member_grace_days) VALUES (true, 1)',
  ])('refuses bot: %s', async (sql) => {
    await expect(bot().query(sql)).rejects.toMatchObject({ code: '42501' });
  });

  it('take the grace of migrate for departures after it, never less than a day', async () => {
    await bot().query('UPDATE empirebot.guild SET left_at = now() WHERE id = 1');

    await runMigrate(database, { memberGraceDays: 7 });
    await bot().query('UPDATE empirebot.guild SET left_at = now() WHERE id = 2');

    expect(await dates(1)).toMatchObject({ grace: { days: 30 } });
    expect(await dates(2)).toMatchObject({ grace: { days: 7 } });
    await expect(runMigrate(database, { memberGraceDays: 0 })).rejects.toMatchObject({ code: '23514' });
  });
});
