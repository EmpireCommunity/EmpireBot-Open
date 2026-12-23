import type { DataClient, Person } from '@empirecommunity/bot-contracts';

import type { Pool } from './connection.js';
import { personFilter } from './person.js';
import { transaction } from './transaction.js';

/** Privacy requests and deletion tombstones. Every age is by the clock of the database. */

// One request of a member at a time: two asked for together cannot both pass the check.
const oneAtATime = (db: DataClient, { guildId, userId }: Person) =>
  db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`privacy:${guildId}:${userId}`]);

// What never became a request that was handled is not kept.
async function dropUnhandled(db: DataClient, person: Person, kind: 'export' | 'erase'): Promise<void> {
  const own = personFilter(person);
  const unhandled = kind === 'erase' ? "('awaiting_confirmation', 'expired')" : "('expired')";
  await db.query(
    `DELETE FROM empirebot.privacy_request WHERE ${own.where} AND kind = $3 AND status IN ${unhandled}`,
    [...own.values, kind],
  );
}

/** Once per hour: null when the request was recorded, else the seconds still to wait. */
export async function openExportRequest(pool: Pool, person: Person, id: string): Promise<number | null> {
  const own = personFilter(person);
  return transaction(pool, async (client) => {
    await oneAtATime(client, person);
    await dropUnhandled(client, person, 'export');
    const { rows } = await client.query<{ wait: number }>(
      `SELECT ceil(extract(epoch FROM (created_at + interval '1 hour' - now())))::int AS wait
         FROM empirebot.privacy_request
        WHERE ${own.where} AND kind = 'export' AND status IN ('pending', 'done')
          AND created_at > now() - interval '1 hour'
        ORDER BY created_at DESC LIMIT 1`,
      [...own.values],
    );
    if (rows[0]) return rows[0].wait;
    await client.query(
      `INSERT INTO empirebot.privacy_request (id, guild_id, user_id, kind, status)
       VALUES ($1, $2, $3, 'export', 'pending')`,
      [id, ...own.values],
    );
    return null;
  });
}

/** One that was not delivered does not count towards the hour. */
export async function closeExportRequest(db: DataClient, id: string, delivered: boolean): Promise<void> {
  await db.query(
    `UPDATE empirebot.privacy_request SET status = $2, updated_at = now()
      WHERE id = $1 AND kind = 'export' AND status = 'pending'`,
    [id, delivered ? 'done' : 'expired'],
  );
}

export async function openEraseRequest(pool: Pool, person: Person, id: string): Promise<void> {
  const own = personFilter(person);
  await transaction(pool, async (client) => {
    await oneAtATime(client, person);
    await dropUnhandled(client, person, 'erase');
    await client.query(
      `INSERT INTO empirebot.privacy_request (id, guild_id, user_id, kind, status)
       VALUES ($1, $2, $3, 'erase', 'awaiting_confirmation')`,
      [id, ...own.values],
    );
  });
}

/**
 * The member, the server, the status and an age under 5 minutes must all match, or nothing is written. The tombstone is
 * written with the confirmation, so that no confirmed deletion is missing from it.
 */
export async function confirmEraseRequest(pool: Pool, person: Person, id: string): Promise<boolean> {
  const own = personFilter(person);
  return transaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE empirebot.privacy_request SET status = 'pending', updated_at = now()
        WHERE ${own.where} AND id = $3 AND kind = 'erase' AND status = 'awaiting_confirmation'
          AND created_at > now() - interval '5 minutes'`,
      [...own.values, id],
    );
    if (rowCount !== 1) return false;
    await client.query(
      'INSERT INTO empirebot.deletion_tombstone (guild_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [...own.values],
    );
    return true;
  });
}

/** Whose deletion a confirmed request is, or null when there is nothing left to do. */
export async function loadPendingErase(db: DataClient, id: string): Promise<Person | null> {
  const { rows } = await db.query<{ guildId: string; userId: string }>(
    `SELECT guild_id::text AS "guildId", user_id::text AS "userId" FROM empirebot.privacy_request
      WHERE id = $1 AND kind = 'erase' AND status = 'pending'`,
    [id],
  );
  return rows[0] ?? null;
}

export async function completeEraseRequest(db: DataClient, id: string): Promise<void> {
  await db.query(
    `UPDATE empirebot.privacy_request SET status = 'done', updated_at = now()
      WHERE id = $1 AND kind = 'erase' AND status = 'pending'`,
    [id],
  );
}

export async function loadPendingEraseIds(db: DataClient): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM empirebot.privacy_request WHERE kind = 'erase' AND status = 'pending' ORDER BY created_at",
  );
  return rows.map(({ id }) => id);
}

export interface Tombstone {
  readonly guildId: string;
  readonly userId: string;
  readonly scope: 'member';
  /** As the database writes it, to the microsecond. */
  readonly at: string;
}

export async function loadTombstones(db: DataClient): Promise<Tombstone[]> {
  const { rows } = await db.query<Tombstone>(
    `SELECT guild_id::text AS "guildId", user_id::text AS "userId", scope, at::text AS at
       FROM empirebot.deletion_tombstone ORDER BY deletion_tombstone.at, guild_id, user_id`,
  );
  return rows;
}

/** Writes back a tombstone a restored database lost. */
export async function saveTombstone(db: DataClient, { guildId, userId, scope, at }: Tombstone): Promise<void> {
  await db.query(
    `INSERT INTO empirebot.deletion_tombstone (guild_id, user_id, scope, at) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`,
    [guildId, userId, scope, at],
  );
}
