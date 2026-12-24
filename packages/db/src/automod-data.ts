import type { DataClient, DataReport, ExportSection, Person } from '@empirecommunity/bot-contracts';

import { personFilter } from './person.js';

/** What `automod_state` holds about people: who saved the ban action (docs/contracts/data.md, "Tables of messages"). */

export async function exportAutomodState(db: DataClient, person: Person): Promise<ExportSection[]> {
  const own = personFilter(person, { column: 'ban_saved_by' });
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT ban_saved_at AS "savedAt" FROM empirebot.automod_state WHERE ${own.where}`,
    [...own.values],
  );
  return rows.length > 0 ? [{ name: 'banActionYouSaved', records: rows }] : [];
}

export async function eraseFromAutomodState(tx: DataClient, person: Person): Promise<DataReport> {
  const own = personFilter(person, { column: 'ban_saved_by' });
  const { rowCount } = await tx.query(
    `UPDATE empirebot.automod_state SET ban_saved_by = NULL WHERE ${own.where}`,
    [...own.values],
  );
  return { deleted: 0, anonymized: rowCount ?? 0 };
}

export async function eraseServerAutomodState(tx: DataClient, guildId: string): Promise<void> {
  await tx.query('DELETE FROM empirebot.automod_state WHERE guild_id = $1', [guildId]);
}
