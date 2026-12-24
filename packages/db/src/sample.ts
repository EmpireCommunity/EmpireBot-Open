import { fileURLToPath } from 'node:url';

import type { DataClient, Person } from '@empirecommunity/bot-contracts';

import { personFilter } from './person.js';
import type { MigrationSeries } from './plan.js';

/** The table of the sample module, in a series of its own that only a host with the module runs. */
export const sampleMigrations: MigrationSeries = {
  name: 'sample',
  directory: fileURLToPath(new URL('../migrations/sample', import.meta.url)),
};

/** Only of a member the mirror lists now, so that every row has a departure to be purged by. */
export async function recordGreeting(db: DataClient, person: Person): Promise<void> {
  const own = personFilter(person);
  await db.query(
    `INSERT INTO empirebot.sample_greeting AS g (guild_id, user_id)
     SELECT guild_id, user_id FROM empirebot.member WHERE ${own.where} AND left_at IS NULL
     ON CONFLICT (guild_id, user_id) DO UPDATE SET greetings = g.greetings + 1, greeted_at = now()`,
    [...own.values],
  );
}

export async function loadGreetings(db: DataClient, person: Person): Promise<Record<string, unknown>[]> {
  const own = personFilter(person);
  const { rows } = await db.query(
    `SELECT greetings, greeted_at AS "greetedAt" FROM empirebot.sample_greeting WHERE ${own.where}`,
    [...own.values],
  );
  return rows as Record<string, unknown>[];
}

export async function deleteGreetings(tx: DataClient, person: Person): Promise<number> {
  const own = personFilter(person);
  const { rowCount } = await tx.query(`DELETE FROM empirebot.sample_greeting WHERE ${own.where}`, [...own.values]);
  return rowCount ?? 0;
}

export async function deleteDepartedGreetings(tx: DataClient, now: Date): Promise<number> {
  const { rowCount } = await tx.query(
    `DELETE FROM empirebot.sample_greeting s USING empirebot.member m, empirebot.retention_setting r
      WHERE m.guild_id = s.guild_id AND m.user_id = s.user_id
        AND m.left_at IS NOT NULL AND m.left_at <= $1::timestamptz - make_interval(days => r.member_grace_days)`,
    [now],
  );
  return rowCount ?? 0;
}

export async function deleteServerGreetings(tx: DataClient, guildId: string): Promise<void> {
  await tx.query('DELETE FROM empirebot.sample_greeting WHERE guild_id = $1', [guildId]);
}
