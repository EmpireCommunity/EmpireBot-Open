// The two audit functions of migration 0005 and the rights around them, on a real PostgreSQL.
import { sampleMigrations, sharedMigrations } from '@empirecommunity/bot-db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createTestDatabase, runMigrate, type TestDatabase, type TestRole } from '../testkit/database.testkit.js';

const HERE = '1';
const THERE = '2';
const MEMBER = '10';
const PSEUDONYM = `p:${'a'.repeat(64)}`;

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { series: [sharedMigrations, sampleMigrations] });
});
afterAll(() => database.drop());

const run = async (role: TestRole, sql: string, values: unknown[] = []) =>
  (await database.pool(role).query(sql, values)).rows as Record<string, unknown>[];
const owner = (sql: string, values: unknown[] = []) => run('postgres', sql, values);

const purge = (guildId: string | null, role: TestRole = 'empirebot_bot') =>
  run(role, 'SELECT empirebot.purge_audit($1)', [guildId]);

beforeEach(async () => {
  for (const table of ['sample_greeting', 'audit_event', 'change_notice', 'guild']) {
    await owner(`DELETE FROM empirebot.${table}`);
  }
  await owner(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES (${HERE}, 'g', 90), (${THERE}, 'h', 90)`);
});

// The trigger that dates a departure answers to the owner too: it is off only while the date is put in the past.
async function departedLongAgo(guildId: string) {
  await owner('ALTER TABLE empirebot.guild DISABLE TRIGGER set_departure_dates');
  try {
    await owner(
      `UPDATE empirebot.guild SET left_at = now() - interval '31 days', purge_after = now() - interval '1 day'
        WHERE id = $1`,
      [guildId],
    );
  } finally {
    await owner('ALTER TABLE empirebot.guild ENABLE TRIGGER set_departure_dates');
  }
}

const audit = (guildId: string, row: Record<string, string | null>) => {
  const full = { guild_id: guildId, actor_kind: 'member', action: 'test.action', outcome: 'success', ...row };
  const columns = Object.keys(full);
  const places = columns.map((_, index) => `$${index + 1}`);
  return owner(
    `INSERT INTO empirebot.audit_event (${columns.join(', ')}) VALUES (${places.join(', ')})`,
    Object.values(full),
  );
};

const rowsOf = (table: string, guildId: string) =>
  owner(`SELECT * FROM empirebot.${table} WHERE ${table === 'guild' ? 'id' : 'guild_id'} = $1`, [guildId]);

describe('who may call the audit functions', () => {
  it('is the bot alone', async () => {
    for (const signature of ['pseudonymize_audit(bigint, bigint, text)', 'purge_audit(bigint)']) {
      const rows = await owner(
        `SELECT has_function_privilege('empirebot_bot', $1, 'EXECUTE') AS bot,
                has_function_privilege('empirebot_web', $1, 'EXECUTE') AS web,
                EXISTS (SELECT 1 FROM aclexplode((SELECT proacl FROM pg_proc WHERE oid = $1::regprocedure)) a
                         WHERE a.grantee = 0) AS public`,
        [`empirebot.${signature}`],
      );
      expect(rows).toEqual([{ bot: true, web: false, public: false }]);
    }
    await expect(purge(null, 'empirebot_web')).rejects.toMatchObject({ code: '42501' });
    await expect(
      run('empirebot_web', 'SELECT empirebot.pseudonymize_audit(1, 10, $1)', [PSEUDONYM]),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('pseudonymize_audit', () => {
  const call = (values: unknown[]) => run('empirebot_bot', 'SELECT empirebot.pseudonymize_audit($1, $2, $3)', values);

  it.each([
    ['no server', [null, MEMBER, PSEUDONYM]],
    ['no member', [HERE, null, PSEUDONYM]],
    ['no pseudonym', [HERE, MEMBER, null]],
    ['an id as pseudonym', [HERE, MEMBER, '999']],
    ['a short pseudonym', [HERE, MEMBER, 'p:abc']],
    ['upper case', [HERE, MEMBER, `p:${'A'.repeat(64)}`]],
    ['text around it', [HERE, MEMBER, `${PSEUDONYM}x`]],
  ])('refuses %s', async (_, values) => {
    await expect(call(values)).rejects.toMatchObject({ code: '22023' });
  });

  it('replaces the id and clears the reason on the rows of that member in that server only', async () => {
    await audit(HERE, { actor_id: MEMBER, reason: 'r1', target_kind: 'role', target_id: MEMBER });
    await audit(HERE, { actor_id: '11', reason: 'r2', target_kind: 'member', target_id: MEMBER });
    await audit(HERE, { actor_id: '11', reason: 'r3', target_kind: 'member', target_id: '12' });
    await audit(HERE, { actor_kind: 'system', actor_id: MEMBER, reason: 'r4' });
    await audit(THERE, { actor_id: MEMBER, reason: 'r5' });

    await call([HERE, MEMBER, PSEUDONYM]);
    await call([HERE, MEMBER, PSEUDONYM]);

    expect(await owner('SELECT actor_id, target_id, reason FROM empirebot.audit_event ORDER BY id')).toEqual([
      // A role with the same number as the member is not the member.
      { actor_id: PSEUDONYM, target_id: MEMBER, reason: null },
      { actor_id: '11', target_id: PSEUDONYM, reason: null },
      { actor_id: '11', target_id: '12', reason: 'r3' },
      { actor_id: MEMBER, target_id: null, reason: 'r4' },
      { actor_id: MEMBER, target_id: null, reason: 'r5' },
    ]);
  });
});

describe('purge_audit of a server', () => {
  const NOT_DUE = { code: '55000' };

  it('refuses a server that is not due, and the bot removes no server row by itself', async () => {
    await audit(HERE, { actor_id: MEMBER });

    await expect(purge('999')).rejects.toMatchObject(NOT_DUE);
    await expect(purge(HERE)).rejects.toMatchObject(NOT_DUE);
    // Just left: the grace runs.
    await run('empirebot_bot', 'UPDATE empirebot.guild SET left_at = now() WHERE id = $1', [HERE]);
    await expect(purge(HERE)).rejects.toMatchObject(NOT_DUE);
    await expect(run('empirebot_bot', 'DELETE FROM empirebot.guild WHERE id = $1', [HERE])).rejects.toMatchObject({
      code: '42501',
    });

    expect(await rowsOf('audit_event', HERE)).toHaveLength(1);
    expect(await rowsOf('guild', HERE)).toHaveLength(1);
  });

  it('removes nothing while a row of a module is left', async () => {
    await audit(HERE, { actor_id: MEMBER });
    await owner('INSERT INTO empirebot.sample_greeting (guild_id, user_id) VALUES ($1, $2)', [HERE, MEMBER]);
    await departedLongAgo(HERE);

    await expect(purge(HERE)).rejects.toMatchObject({ code: '23503' });

    expect(await rowsOf('audit_event', HERE)).toHaveLength(1);
    expect(await rowsOf('guild', HERE)).toHaveLength(1);
  });

  it('removes the audit rows, the notices and the row of a due server, and of no other', async () => {
    for (const guildId of [HERE, THERE]) {
      await audit(guildId, { actor_id: MEMBER });
      await owner(
        `INSERT INTO empirebot.change_notice (guild_id, table_name, operation, key, db_role)
         VALUES ($1, 'guild_module', 'insert', '{}', 'x')`,
        [guildId],
      );
    }
    await owner('INSERT INTO empirebot.deletion_tombstone (guild_id, user_id) VALUES ($1, $2)', [HERE, MEMBER]);
    await departedLongAgo(HERE);

    await purge(HERE);

    for (const table of ['audit_event', 'change_notice', 'guild']) {
      expect(await rowsOf(table, HERE)).toEqual([]);
      expect(await rowsOf(table, THERE)).toHaveLength(1);
    }
    // What redoes a deletion after a restore stays.
    expect(await rowsOf('deletion_tombstone', HERE)).toHaveLength(1);
    await owner('DELETE FROM empirebot.deletion_tombstone');
  });
});

describe('purge_audit by age', () => {
  it('removes the audit rows older than a year by the clock of the database, and no newer one', async () => {
    await audit(HERE, { actor_id: 'old' });
    await audit(HERE, { actor_id: 'recent' });
    await owner(`UPDATE empirebot.audit_event SET at = now() - interval '1 year 1 day' WHERE actor_id = 'old'`);
    await owner(`UPDATE empirebot.audit_event SET at = now() - interval '11 months' WHERE actor_id = 'recent'`);

    await purge(null);

    expect(await owner('SELECT actor_id FROM empirebot.audit_event')).toEqual([{ actor_id: 'recent' }]);
  });
});
