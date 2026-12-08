import type { Pool } from './connection.js';

/**
 * Called before the gateway login and after every new Identify: events may have been missed, so no server is fresh
 * until it is synchronized again. The times of the last synchronization stay: the panel reads those, not the state.
 */
export async function markMirrorStale(pool: Pick<Pool, 'query'>): Promise<void> {
  await pool.query("UPDATE empirebot.guild_sync SET state = 'stale' WHERE state <> 'stale'");
}
