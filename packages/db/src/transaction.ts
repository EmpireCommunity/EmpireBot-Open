import type { Client, Pool } from './connection.js';

/** Runs `work` in one transaction: committed when it returns, rolled back when it throws. */
export async function transaction<T>(pool: Pick<Pool, 'connect'>, work: (client: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  // The pool stops listening while a client is in use, so a connection the server drops while no statement runs would
  // end the process; the next statement fails instead. One drop can be reported twice.
  const dropped = (error: Error) => (broken = error);
  client.on('error', dropped);
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    // A connection that cannot roll back does not return to the pool.
    await client.query('ROLLBACK').catch((failure: Error) => (broken = failure));
    throw error;
  } finally {
    client.removeListener('error', dropped);
    client.release(broken);
  }
}

/**
 * Locks the permission revision of a server and says what it is, or null when the mirror holds no such server. Taken
 * before the grants and command rules, the order every writer of them follows, so that two of them cannot deadlock.
 */
export async function lockRevision(client: Client, guildId: string): Promise<number | null> {
  await client.query(
    `INSERT INTO empirebot.permission_revision (guild_id)
     SELECT id FROM empirebot.guild WHERE id = $1 ON CONFLICT DO NOTHING`,
    [guildId],
  );
  const { rows } = await client.query<{ revision: number }>(
    'SELECT revision FROM empirebot.permission_revision WHERE guild_id = $1 FOR UPDATE',
    [guildId],
  );
  return rows[0]?.revision ?? null;
}

export async function bumpRevision(client: Client, guildId: string): Promise<number> {
  const { rows } = await client.query<{ revision: number }>(
    'UPDATE empirebot.permission_revision SET revision = revision + 1 WHERE guild_id = $1 RETURNING revision',
    [guildId],
  );
  const [row] = rows;
  if (!row) throw new Error('no permission revision to increment');
  return row.revision;
}
