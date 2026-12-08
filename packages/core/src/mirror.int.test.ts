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
