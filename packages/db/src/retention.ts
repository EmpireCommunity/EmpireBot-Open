import type { Client } from './connection.js';

/**
 * The grace of departures, kept where bot can only read it. A removed server keeps the date fixed when it was removed; a
 * member has none, so lowering the grace removes at the next purge members who already left.
 */
export async function setMemberGraceDays(client: Pick<Client, 'query'>, days: number): Promise<void> {
  await client.query('UPDATE empirebot.retention_setting SET member_grace_days = $1', [days]);
}
