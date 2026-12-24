import type { DataClient, DataReport, ExportSection, Person } from '@empirecommunity/bot-contracts';

import { personFilter } from './person.js';

/** What the core holds about people: exported, erased and purged (docs/contracts/data.md). */

async function rows(db: DataClient, text: string, values: readonly unknown[]) {
  const result = await db.query(text, [...values]);
  return result.rows as Record<string, unknown>[];
}

async function count(db: DataClient, text: string, values: readonly unknown[]): Promise<number> {
  const { rowCount } = await db.query(text, [...values]);
  return rowCount ?? 0;
}

// Text written by someone else, and the ids of others, are left out: reasons, authors and targets that are members.
const ACTOR = "(actor_kind IN ('member', 'panel') AND actor_id = $2)";
const AUDIT = `
  SELECT at, action, outcome, CASE WHEN ${ACTOR} THEN 'actor' ELSE 'target' END AS "as",
         CASE WHEN target_kind <> 'member' THEN target_kind END AS "targetKind",
         CASE WHEN target_kind <> 'member' THEN target_id END AS "targetId", detail
    FROM empirebot.audit_event
   WHERE guild_id = $1 AND (${ACTOR} OR (target_kind = 'member' AND target_id = $2))
   ORDER BY id`;

export async function exportCoreData(db: DataClient, person: Person): Promise<ExportSection[]> {
  const own = personFilter(person);
  const anywhere = personFilter(person, { perServer: false });
  const authored = personFilter(person, { column: 'author_id' });
  const changed = personFilter(person, { column: 'updated_by' });
  const owned = personFilter(person, { column: 'owner_id' });
  const queries: readonly [name: string, text: string, values: readonly string[]][] = [
    [
      'member',
      `SELECT locale, gender, joined_at AS "joinedAt", left_at AS "leftAt" FROM empirebot.member WHERE ${own.where}`,
      own.values,
    ],
    [
      'memberRoles',
      `SELECT role_id::text AS "roleId" FROM empirebot.member_role WHERE ${own.where} ORDER BY role_id`,
      own.values,
    ],
    [
      'serverOwner',
      `SELECT true AS "ownsThisServer" FROM empirebot.guild WHERE ${owned.where.replace('guild_id', 'id')}`,
      owned.values,
    ],
    [
      'staffVerification',
      `SELECT verified_at AS "verifiedAt" FROM empirebot.staff_verification WHERE ${anywhere.where}`,
      anywhere.values,
    ],
    [
      'block',
      `SELECT created_at AS "createdAt", expires_at AS "expiresAt" FROM empirebot.member_block WHERE ${own.where}`,
      own.values,
    ],
    [
      'blocksYouSet',
      `SELECT created_at AS "createdAt", expires_at AS "expiresAt" FROM empirebot.member_block
        WHERE ${authored.where} ORDER BY created_at`,
      authored.values,
    ],
    [
      'suspension',
      `SELECT suspended_at AS "suspendedAt", lifted_at AS "liftedAt" FROM empirebot.staff_suspension
        WHERE ${own.where}`,
      own.values,
    ],
    [
      'changesYouMade',
      `SELECT 'settings' AS kind, module_id AS "moduleId", updated_at AS "at" FROM empirebot.guild_setting
        WHERE ${changed.where}
       UNION ALL
       SELECT 'module', module_id, updated_at FROM empirebot.guild_module WHERE ${changed.where}
       ORDER BY 1, 2`,
      changed.values,
    ],
    ['auditLog', AUDIT, own.values],
    [
      'privacyRequests',
      `SELECT kind, status, created_at AS "createdAt" FROM empirebot.privacy_request WHERE ${own.where}
        ORDER BY created_at`,
      own.values,
    ],
    ['deletions', `SELECT scope, at FROM empirebot.deletion_tombstone WHERE ${own.where} ORDER BY at`, own.values],
  ];
  const sections: ExportSection[] = [];
  for (const [name, text, values] of queries) {
    const records = await rows(db, text, values);
    if (records.length > 0) sections.push({ name, records });
  }
  return sections;
}

/**
 * Removes or unlinks what the server holds about one person. Of someone still there, the id and roles stay, as
 * authorization needs them; an active block stays. Run it inside a transaction.
 */
export async function eraseMemberOfServer(tx: DataClient, person: Person, pseudonym: string): Promise<DataReport> {
  const own = personFilter(person);
  const { rows: audit } = await tx.query<{ changed: number }>(
    'SELECT empirebot.pseudonymize_audit($1, $2, $3) AS changed',
    [...own.values, pseudonym],
  );
  let deleted = await count(tx, `DELETE FROM empirebot.member WHERE ${own.where} AND left_at IS NOT NULL`, own.values);
  let anonymized = audit[0]?.changed ?? 0;
  anonymized += await count(
    tx,
    `UPDATE empirebot.member SET locale = NULL, gender = NULL
      WHERE ${own.where} AND (locale IS NOT NULL OR gender IS NOT NULL)`,
    own.values,
  );
  deleted += await count(tx, `DELETE FROM empirebot.member_block WHERE ${own.where} AND expires_at <= now()`, own.values);
  for (const [table, column] of [
    ['member_block', 'author_id'],
    ['guild_setting', 'updated_by'],
    ['guild_module', 'updated_by'],
    ['staff_suspension', 'lifted_by'],
  ] as const) {
    const filter = personFilter(person, { column });
    anonymized += await count(tx, `UPDATE empirebot.${table} SET ${column} = NULL WHERE ${filter.where}`, filter.values);
  }
  return { deleted, anonymized };
}

/** The two-factor record is one per person, not per server: an erase asked for by them removes it. */
export async function eraseStaffVerification(tx: DataClient, person: Person): Promise<number> {
  const filter = personFilter(person, { perServer: false });
  return count(tx, `DELETE FROM empirebot.staff_verification WHERE ${filter.where}`, filter.values);
}

/**
 * At most `limit` of the members whose grace has passed by `now`, their rows locked so that none comes back halfway.
 * The grace is the current one: no purge date is kept for a member.
 */
export async function lockDepartedMembers(tx: DataClient, now: Date, limit: number): Promise<Person[]> {
  const { rows: departed } = await tx.query<{ guildId: string; userId: string }>(
    `SELECT m.guild_id::text AS "guildId", m.user_id::text AS "userId"
       FROM empirebot.member m, empirebot.retention_setting r
      WHERE m.left_at IS NOT NULL AND m.left_at <= $1::timestamptz - make_interval(days => r.member_grace_days)
      ORDER BY m.guild_id, m.user_id
      LIMIT $2
        FOR UPDATE OF m`,
    [now, limit],
  );
  return departed;
}

// Module tables are gone by now, and the recorded ones write records that purge_audit removes at the end.
const SERVER_TABLES = [
  'command_rule',
  'permission_grant',
  'guild_module',
  'guild_setting',
  'permission_revision',
  'guild_alert_channel',
  'member_block',
  'staff_suspension',
  'member_role',
  'member',
  'guild_sync',
  'guild_channel',
  'guild_role',
  'privacy_request',
] as const;

/** Everything of a server whose grace has passed, its own row included. Fails while any module's rows are left. */
export async function eraseServer(tx: DataClient, guildId: string): Promise<void> {
  for (const table of SERVER_TABLES) await tx.query(`DELETE FROM empirebot.${table} WHERE guild_id = $1`, [guildId]);
  await tx.query('SELECT empirebot.purge_audit($1)', [guildId]);
}

export async function loadDueServers(db: DataClient, now: Date): Promise<string[]> {
  const { rows: due } = await db.query<{ id: string }>(
    'SELECT id::text AS id FROM empirebot.guild WHERE left_at IS NOT NULL AND purge_after <= $1 ORDER BY id',
    [now],
  );
  return due.map(({ id }) => id);
}

/** Locks the row of a server that is still due: one the bot is added to again meanwhile waits, or is skipped. */
export async function lockDueServer(tx: DataClient, guildId: string, now: Date): Promise<boolean> {
  const { rowCount } = await tx.query(
    'SELECT 1 FROM empirebot.guild WHERE id = $1 AND left_at IS NOT NULL AND purge_after <= $2 FOR UPDATE',
    [guildId, now],
  );
  return rowCount === 1;
}

/** What goes by age alone, whoever it is about. */
export async function purgeByAge(tx: DataClient, now: Date, tombstoneDays: number): Promise<number> {
  // Audit rows older than a year, by the clock of the database: no cutoff is passed to the function.
  const { rows: audit } = await tx.query<{ removed: number }>('SELECT empirebot.purge_audit(NULL) AS removed');
  let removed = audit[0]?.removed ?? 0;
  await tx.query(
    `UPDATE empirebot.privacy_request SET status = 'expired', updated_at = $1
      WHERE (status = 'awaiting_confirmation' AND created_at <= $1::timestamptz - interval '5 minutes')
         OR (status = 'pending' AND kind = 'export' AND created_at <= $1::timestamptz - interval '1 hour')`,
    [now],
  );
  // A lifted suspension goes after the largest punishment window, 1 day: the counts start from the lift until then.
  // The owner's, which suspends nothing, goes once announced and past it.
  removed += await count(
    tx,
    `DELETE FROM empirebot.staff_suspension s USING empirebot.guild g
      WHERE g.id = s.guild_id
        AND (s.lifted_at <= $1::timestamptz - interval '1 day'
             OR (s.user_id = g.owner_id AND s.announced_at IS NOT NULL
                 AND s.suspended_at <= $1::timestamptz - interval '1 day'))`,
    [now],
  );
  // A request still waiting for its job is never dropped: it is a deletion that has not happened.
  removed += await count(
    tx,
    `DELETE FROM empirebot.privacy_request WHERE created_at <= $1::timestamptz - interval '1 year'
        AND NOT (kind = 'erase' AND status = 'pending')`,
    [now],
  );
  removed += await count(
    tx,
    'DELETE FROM empirebot.deletion_tombstone WHERE at <= $1::timestamptz - make_interval(days => $2)',
    [now, tombstoneDays],
  );
  removed += await count(
    tx,
    `DELETE FROM empirebot.staff_verification WHERE verified_at <= $1::timestamptz - interval '30 days'`,
    [now],
  );
  removed += await count(tx, 'DELETE FROM empirebot.member_block WHERE expires_at <= $1', [now]);
  return removed;
}
