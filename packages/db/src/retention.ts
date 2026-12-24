import type { Client } from './connection.js';

/**
 * The grace of departures, kept where bot can only read it. A removed server keeps the date fixed when it was removed; a
 * member has none, so lowering the grace removes at the next purge members who already left.
 */
export async function setMemberGraceDays(client: Pick<Client, 'query'>, days: number): Promise<void> {
  await client.query('UPDATE empirebot.retention_setting SET member_grace_days = $1', [days]);
}

/** How long a moderation case is kept after closing, and after its member erased their data or left. */
export async function setCaseRetention(
  client: Pick<Client, 'query'>,
  { retentionDays, linkDays }: { readonly retentionDays: number; readonly linkDays: number },
): Promise<void> {
  await client.query('UPDATE empirebot.retention_setting SET case_retention_days = $1, case_link_days = $2', [
    retentionDays,
    linkDays,
  ]);
}

/** How long a stored message is kept, counted from when it was posted. */
export async function setMessageLogRetention(client: Pick<Client, 'query'>, days: number): Promise<void> {
  await client.query('UPDATE empirebot.retention_setting SET message_log_retention_days = $1', [days]);
}

export async function loadMessageLogRetentionDays(db: Pick<Client, 'query'>): Promise<number> {
  const { rows } = await db.query<{ days: number }>(
    'SELECT message_log_retention_days AS days FROM empirebot.retention_setting',
  );
  const [row] = rows;
  if (!row) throw new Error('the database holds no retention settings');
  return row.days;
}
