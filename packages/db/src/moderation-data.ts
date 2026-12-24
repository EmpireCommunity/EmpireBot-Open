import type { DataClient, DataReport, ExportSection, Person } from '@empirecommunity/bot-contracts';

import { personFilter } from './person.js';

/** What the moderation tables hold about people: exported, erased and purged (docs/contracts/moderation.md, "Tables"). */

async function count(db: DataClient, text: string, values: readonly unknown[]): Promise<number> {
  const { rowCount } = await db.query(text, [...values]);
  return rowCount ?? 0;
}

async function rows(db: DataClient, text: string, values: readonly unknown[]) {
  const result = await db.query(text, [...values]);
  return result.rows as Record<string, unknown>[];
}

/** A person's own cases with no id of staff, and those they made with no id of the member. */
export async function exportCases(db: DataClient, person: Person): Promise<ExportSection[]> {
  const own = personFilter(person, { column: 'target_id' });
  const made = personFilter(person, { column: 'author_id' });
  const sections = [
    {
      name: 'cases',
      records: await rows(
        db,
        `SELECT number, kind, state, created_at AS "createdAt", ends_at AS "endsAt", closed_at AS "closedAt",
                closed_as AS "closedAs", reason
           FROM empirebot.moderation_case WHERE ${own.where} ORDER BY number`,
        own.values,
      ),
    },
    {
      name: 'casesYouMade',
      records: await rows(
        db,
        `SELECT kind, created_at AS "createdAt" FROM empirebot.moderation_case
          WHERE ${made.where} AND NOT author_erased ORDER BY number`,
        made.values,
      ),
    },
  ];
  return sections.filter(({ records }) => records.length > 0);
}

/**
 * The cases about the person stay, and will be deleted after `CASE_LINK_DAYS` from `at`; a later run never moves that
 * later. Their id goes from the cases they made and the undos they asked for. A case young enough to count for a limit
 * only hides its author until a purge. Run it inside a transaction.
 */
export async function eraseFromCases(tx: DataClient, person: Person, at: Date): Promise<DataReport> {
  const own = personFilter(person, { column: 'target_id' });
  await tx.query(
    `UPDATE empirebot.moderation_case
        SET link_ends_at = CASE WHEN link_origin = 'erase' THEN least(link_ends_at, e.ends) ELSE e.ends END,
            link_origin = 'erase'
       FROM (SELECT $3::timestamptz + make_interval(days => case_link_days) AS ends
               FROM empirebot.retention_setting) e
      WHERE ${own.where}`,
    [...own.values, at],
  );
  const made = personFilter(person, { column: 'author_id' });
  let anonymized = await count(
    tx,
    // 1 day is the largest window a limit can have.
    `UPDATE empirebot.moderation_case
        SET author_erased = true,
            author_id = CASE WHEN created_at > $3::timestamptz - interval '1 day' THEN author_id END
      WHERE ${made.where}`,
    [...made.values, at],
  );
  const undone = personFilter(person, { column: 'undo_by' });
  anonymized += await count(
    tx,
    `UPDATE empirebot.moderation_case SET undo_by = NULL, undo_reason = NULL WHERE ${undone.where}`,
    undone.values,
  );
  return { deleted: 0, anonymized };
}

/**
 * The daily purge: links of members who left, mutes whose end passed, authors marked by an erase and cases past their
 * time. Before the core removes departed members, whose rows say when they left.
 */
export async function purgeCases(tx: DataClient, now: Date): Promise<DataReport> {
  await tx.query(
    `UPDATE empirebot.moderation_case c
        SET link_ends_at = m.left_at + make_interval(days => r.case_link_days), link_origin = 'leave'
       FROM empirebot.member m, empirebot.retention_setting r
      WHERE m.guild_id = c.guild_id AND m.user_id = c.target_id AND m.left_at IS NOT NULL
        AND (c.link_origin IS NULL
             OR (c.link_origin = 'leave' AND c.link_ends_at <> m.left_at + make_interval(days => r.case_link_days)))`,
  );
  // Back again: only the end that their departure set goes.
  await tx.query(
    `UPDATE empirebot.moderation_case c SET link_ends_at = NULL, link_origin = NULL
       FROM empirebot.member m
      WHERE m.guild_id = c.guild_id AND m.user_id = c.target_id AND m.left_at IS NULL AND c.link_origin = 'leave'`,
  );
  // A pending mute is recovery's to settle first.
  await tx.query(
    `UPDATE empirebot.moderation_case SET closed_at = ends_at, closed_as = 'expired'
      WHERE kind = 'mute' AND closed_at IS NULL AND state <> 'pending' AND ends_at <= $1`,
    [now],
  );
  const anonymized = await count(
    tx,
    `UPDATE empirebot.moderation_case SET author_id = NULL
      WHERE author_erased AND author_id IS NOT NULL AND created_at <= $1::timestamptz - interval '1 day'`,
    [now],
  );
  // The earlier of the two ends, and never a ban or mute that is in force.
  const deleted = await count(
    tx,
    `DELETE FROM empirebot.moderation_case c USING empirebot.retention_setting r
      WHERE NOT (c.kind IN ('ban', 'mute') AND c.closed_at IS NULL AND c.state <> 'failed')
        AND (c.closed_at <= $1::timestamptz - make_interval(days => r.case_retention_days)
             OR c.link_ends_at <= $1)`,
    [now],
  );
  return { deleted, anonymized };
}

export async function eraseServerCases(tx: DataClient, guildId: string): Promise<void> {
  await tx.query('DELETE FROM empirebot.moderation_case WHERE guild_id = $1', [guildId]);
  await tx.query('DELETE FROM empirebot.moderation_counter WHERE guild_id = $1', [guildId]);
}
