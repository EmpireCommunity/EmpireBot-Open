import type { Client } from './connection.js';

/** The grace of departures, kept where bot can only read it. It applies to departures recorded after it. */
export async function setMemberGraceDays(client: Pick<Client, 'query'>, days: number): Promise<void> {
  await client.query('UPDATE empirebot.retention_setting SET member_grace_days = $1', [days]);
}
