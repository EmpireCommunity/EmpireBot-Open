import type {
  AuditEntry,
  CaseClosure,
  CaseState,
  ModerationCase,
  PunishmentKind,
  StaffAudit,
} from '@empirecommunity/bot-contracts';

import { insertStaffActions } from './audit.js';
import type { Client, Pool } from './connection.js';
import { transaction } from './transaction.js';

/** Moderation cases and the limit of a staff member (docs/contracts/moderation.md). */

const CASE = `guild_id::text AS "guildId", number, kind, target_id::text AS "targetId", author_id::text AS "authorId",
  author_erased AS "authorErased", rule, reason, state, message_sent AS "messageSent", created_at AS "createdAt",
  ends_at AS "endsAt", undo_by::text AS "undoBy", undo_reason AS "undoReason", closed_at AS "closedAt",
  closed_as AS "closedAs"`;

type Queryable = Pick<Pool, 'query'>;

/** Whether it stands: at most one such ban and one such mute per member. */
const OPEN = `closed_at IS NULL AND state <> 'failed'`;

/** The audit row of a finished punishment or undo. The database fills id, producer and time. */
export interface CaseAudit {
  readonly actorKind: 'member' | 'system';
  readonly actorId: string;
  readonly capability: string;
  readonly outcome: 'success' | 'failure';
  readonly reason: string;
}

/**
 * A member who erased their data is not named again, whatever writes the row: it says neither who the case is about nor
 * why, and the case number leads to it. Read as the row is written, and locked, so that an erase under way counts.
 */
async function insertCaseAudit(
  client: Queryable,
  { guildId, number, state, rule }: Pick<ModerationCase, 'guildId' | 'number' | 'state' | 'rule'>,
  audit: CaseAudit,
): Promise<void> {
  const detail: AuditEntry['detail'] = { case: number, state };
  // What the bot does by itself to a rule's case, recovery and expiry included, is the rule's.
  const actorId = audit.actorKind === 'system' && rule !== null ? rule : audit.actorId;
  await client.query(
    `INSERT INTO empirebot.audit_event
       (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome, reason, detail)
     SELECT guild_id, $3, $4, $5,
            CASE WHEN link_origin IS DISTINCT FROM 'erase' THEN 'member' END,
            CASE WHEN link_origin IS DISTINCT FROM 'erase' THEN target_id::text END,
            $6,
            CASE WHEN link_origin IS DISTINCT FROM 'erase' THEN $7::text END,
            $8::jsonb
       FROM empirebot.moderation_case WHERE guild_id = $1 AND number = $2
        FOR SHARE`,
    [guildId, number, audit.actorKind, actorId, audit.capability, audit.outcome, audit.reason, JSON.stringify(detail)],
  );
}

async function one(client: Queryable, text: string, values: unknown[]): Promise<ModerationCase | null> {
  const { rows } = await client.query<ModerationCase>(text, values);
  return rows[0] ?? null;
}

export function findCase(pool: Queryable, guildId: string, number: number): Promise<ModerationCase | null> {
  return one(pool, `SELECT ${CASE} FROM empirebot.moderation_case WHERE guild_id = $1 AND number = $2`, [
    guildId,
    number,
  ]);
}

export function findCaseByRequest(pool: Queryable, guildId: string, requestId: string): Promise<ModerationCase | null> {
  return one(pool, `SELECT ${CASE} FROM empirebot.moderation_case WHERE guild_id = $1 AND request_id = $2`, [
    guildId,
    requestId,
  ]);
}

export interface CaseSubject {
  readonly guildId: string;
  readonly targetId: string;
  readonly kind: PunishmentKind;
}

export function findPendingCase(pool: Queryable, { guildId, targetId, kind }: CaseSubject) {
  return one(
    pool,
    `SELECT ${CASE} FROM empirebot.moderation_case
      WHERE guild_id = $1 AND target_id = $2 AND kind = $3 AND state = 'pending' ORDER BY number LIMIT 1`,
    [guildId, targetId, kind],
  );
}

/** The ban or mute that stands for the person, if any. */
export function findOpenCase(pool: Queryable, { guildId, targetId, kind }: CaseSubject) {
  return one(
    pool,
    `SELECT ${CASE} FROM empirebot.moderation_case WHERE guild_id = $1 AND target_id = $2 AND kind = $3 AND ${OPEN}`,
    [guildId, targetId, kind],
  );
}

export interface Reservation extends CaseSubject {
  /** The staff member; null for a punishment by a rule. */
  readonly authorId: string | null;
  /** Of a punishment by a rule; `punishments` is then the limit of automatic bans, and of mutes counted apart. */
  readonly rule?: { readonly origin: string; readonly postedAt: Date } | undefined;
  readonly reason: string;
  readonly requestId: string;
  readonly at: Date;
  readonly endsAt: Date | null;
  /** Bans and kicks a staff member may make in the window. */
  readonly punishments: number;
  readonly windowMinutes: number;
  /** Of the audit row of a warning, which is finished when it is made. */
  readonly capability: string;
}

export type Reserved =
  /** `stoppedBans`: this ban reached the limit of automatic bans. */
  | { readonly status: 'reserved' | 'duplicate'; readonly case: ModerationCase; readonly stoppedBans?: boolean }
  /** `moderation` is off; or the member was freed from a punishment after the message was posted. */
  | { readonly status: 'module_off' | 'lifted_since' }
  /** No rule bans in this server any more. `now`: found so by this request. */
  | { readonly status: 'bans_stopped'; readonly now: boolean }
  /** `limit_suspended`: this request went over the limit of punishments and suspended its author. */
  | { readonly status: 'suspended' | 'limit' | 'limit_suspended' }
  | { readonly status: 'in_progress' | 'open'; readonly number: number };

/**
 * What refuses a punishment by a rule, under the lock of the counter. Bans stay stopped past any window and restart,
 * until whoever may choose the ban saves it again; only bans made after that count.
 */
async function refuseRule(client: Client, wanted: Reservation, postedAt: Date): Promise<Reserved | { made: number }> {
  const { guildId, targetId, kind, at, punishments, windowMinutes } = wanted;
  const { rows } = await client.query<{ on: boolean; lifted: boolean; stopped: boolean; made: number }>(
    `WITH state AS (SELECT ban_saved_at, bans_stopped_at FROM empirebot.automod_state WHERE guild_id = $1)
     SELECT EXISTS (SELECT 1 FROM empirebot.guild_module
                     WHERE guild_id = $1 AND module_id = 'moderation' AND enabled) AS on,
            -- With a few seconds of slack: this time is the database's, and the message's is Discord's. A case closed
            -- as not found was never confirmed, so nobody lifted it.
            EXISTS (SELECT 1 FROM empirebot.moderation_case
                     WHERE guild_id = $1 AND target_id = $2 AND closed_as IN ('lifted', 'lifted_by_hand')
                       AND closed_at >= $4::timestamptz - make_interval(secs => 5)) AS lifted,
            EXISTS (SELECT 1 FROM state WHERE bans_stopped_at IS NOT NULL) AS stopped,
            (SELECT count(*)::int FROM empirebot.moderation_case
              WHERE guild_id = $1 AND kind = $3 AND rule IS NOT NULL
                AND created_at > $5::timestamptz - make_interval(mins => $6)
                AND ($3 <> 'ban' OR created_at >= coalesce((SELECT ban_saved_at FROM state), '-infinity'))) AS made`,
    [guildId, targetId, kind, postedAt, at, windowMinutes],
  );
  const [found] = rows;
  if (!found) throw new Error('the query of the limit returned nothing');
  if (!found.on) return { status: 'module_off' };
  if (found.lifted) return { status: 'lifted_since' };
  if (kind === 'ban' && (found.stopped || found.made >= punishments)) {
    if (!found.stopped) await stopBans(client, guildId, at);
    return { status: 'bans_stopped', now: !found.stopped };
  }
  return found.made >= punishments ? { status: 'limit' } : { made: found.made };
}

/** Who saved the ban action of the rules, unless they erased their data. */
export async function loadBanSaver(pool: Queryable, guildId: string): Promise<string | null> {
  const { rows } = await pool.query<{ by: string | null }>(
    'SELECT ban_saved_by::text AS by FROM empirebot.automod_state WHERE guild_id = $1',
    [guildId],
  );
  return rows[0]?.by ?? null;
}

/** Whether no rule bans in this server any more. */
export async function areRuleBansStopped(pool: Queryable, guildId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    'SELECT 1 FROM empirebot.automod_state WHERE guild_id = $1 AND bans_stopped_at IS NOT NULL',
    [guildId],
  );
  return rowCount === 1;
}

// Every limit is counted and every punishment reserved under this lock.
async function lockCounter(client: Client, guildId: string): Promise<void> {
  await client.query(
    'INSERT INTO empirebot.moderation_counter (guild_id, last_number) VALUES ($1, 0) ON CONFLICT DO NOTHING',
    [guildId],
  );
  await client.query('SELECT 1 FROM empirebot.moderation_counter WHERE guild_id = $1 FOR UPDATE', [guildId]);
}

/**
 * Rules ban again in a server, counting from now: the staff member of `audit`, whom the caller authorized, saved the
 * ban. The only way the stop is cleared, under the counter's lock, so that a reservation under way cannot write it back.
 */
export function resumeRuleBans(pool: Pool, audit: StaffAudit): Promise<void> {
  return transaction(pool, (client) => recordRuleBans(client, audit));
}

/** The same within the transaction given, such as that of the setting that chose the ban. */
export async function recordRuleBans(client: Client, audit: StaffAudit): Promise<void> {
  const { guildId, actorId } = audit;
  await lockCounter(client, guildId);
  await client.query(
    `INSERT INTO empirebot.automod_state AS s (guild_id, ban_saved_by, ban_saved_at)
     VALUES ($1, $2, clock_timestamp())
     ON CONFLICT (guild_id) DO UPDATE
       SET ban_saved_by = excluded.ban_saved_by, ban_saved_at = excluded.ban_saved_at, bans_stopped_at = NULL`,
    [guildId, actorId],
  );
  await insertStaffActions(client, audit, [
    { targetKind: 'module', targetId: 'moderation', detail: { ruleBans: 'resumed' } },
  ]);
}

async function stopBans(client: Client, guildId: string, at: Date): Promise<void> {
  await client.query(
    `INSERT INTO empirebot.automod_state AS s (guild_id, bans_stopped_at) VALUES ($1, $2)
     ON CONFLICT (guild_id) DO UPDATE SET bans_stopped_at = coalesce(s.bans_stopped_at, excluded.bans_stopped_at)`,
    [guildId, at],
  );
}

/** At most this many cases of any kind in the window, or the limit of punishments when it is higher. */
const CASE_LIMIT = 30;

// Under the lock of the counter, so that requests in parallel cannot pass a limit together.
async function countOrRefuse(
  client: Client,
  wanted: Reservation,
): Promise<'suspended' | 'limit' | 'limit_suspended' | null> {
  const { guildId, authorId, at, punishments, windowMinutes } = wanted;
  const { rows } = await client.query<{ owner: boolean; suspended: boolean; punishments: number; cases: number }>(
    `WITH held AS (SELECT lifted_at, suspends FROM empirebot.staff_suspension WHERE guild_id = $1 AND user_id = $2),
          since AS (SELECT greatest($3::timestamptz - make_interval(mins => $4),
                                    (SELECT lifted_at FROM held)) AS at),
          made AS (SELECT kind FROM empirebot.moderation_case, since
                    WHERE guild_id = $1 AND author_id = $2 AND created_at > since.at)
     SELECT (SELECT owner_id = $2 FROM empirebot.guild WHERE id = $1) AS owner,
            EXISTS (SELECT 1 FROM held WHERE lifted_at IS NULL AND suspends) AS suspended,
            (SELECT count(*)::int FROM made WHERE kind IN ('ban', 'kick')) AS punishments,
            (SELECT count(*)::int FROM made) AS cases`,
    [guildId, authorId, at, windowMinutes],
  );
  const [counted] = rows;
  if (!counted) throw new Error('the query of the limit returned nothing');
  if (counted.suspended && !counted.owner) return 'suspended';
  const removing = wanted.kind === 'ban' || wanted.kind === 'kick';
  if (removing && counted.punishments >= punishments) {
    // A row of the owner suspends nothing and only asks for the alert, once a window. The mark never goes back: a row
    // that suspends and stands keeps it and its date, also when its holder is owner by now.
    await client.query(
      `INSERT INTO empirebot.staff_suspension AS s (guild_id, user_id, suspended_at, suspends) VALUES ($1, $2, $3, $5)
       ON CONFLICT (guild_id, user_id) DO UPDATE
         SET suspended_at = CASE WHEN s.lifted_at IS NULL AND s.suspends THEN s.suspended_at ELSE excluded.suspended_at END,
             suspends = excluded.suspends OR (s.lifted_at IS NULL AND s.suspends),
             lifted_at = NULL, lifted_by = NULL, announced_at = NULL
       WHERE s.lifted_at IS NOT NULL
          OR (excluded.suspends AND NOT s.suspends)
          OR CASE WHEN s.suspends THEN s.announced_at ELSE s.suspended_at END
             <= excluded.suspended_at - make_interval(mins => $4)`,
      [guildId, authorId, at, windowMinutes, !counted.owner],
    );
    return counted.owner ? 'limit' : 'limit_suspended';
  }
  return counted.cases >= Math.max(CASE_LIMIT, punishments) ? 'limit' : null;
}

async function insertCase(client: Client, wanted: Reservation): Promise<ModerationCase> {
  const { guildId, kind, targetId, authorId, rule, reason, requestId, at, endsAt, capability } = wanted;
  const { rows } = await client.query<{ number: number }>(
    'UPDATE empirebot.moderation_counter SET last_number = last_number + 1 WHERE guild_id = $1 RETURNING last_number AS number',
    [guildId],
  );
  const warning = kind === 'warn';
  const made = await one(
    client,
    `INSERT INTO empirebot.moderation_case
       (guild_id, number, kind, target_id, author_id, reason, request_id, state, created_at, ends_at, closed_at, rule)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
             -- A rule's case is never older than the last save of the ban, or the limit would not count one that waited
             -- for the lock while the ban was saved.
             greatest($9::timestamptz, CASE WHEN $12::text IS NOT NULL
                                            THEN (SELECT ban_saved_at FROM empirebot.automod_state WHERE guild_id = $1) END),
             $10, $11, $12) RETURNING ${CASE}`,
    [
      guildId,
      rows[0]?.number,
      kind,
      targetId,
      authorId,
      reason,
      requestId,
      warning ? 'applied' : 'pending',
      at,
      endsAt,
      // A kick or a warning is closed when made.
      warning || kind === 'kick' ? at : null,
      rule?.origin ?? null,
    ],
  );
  if (!made) throw new Error('the case was not written');
  if (warning && authorId !== null) {
    await insertCaseAudit(client, made, { actorKind: 'member', actorId: authorId, capability, outcome: 'success', reason });
  }
  return made;
}

/**
 * The first step of a punishment, in one transaction: the lock of the server's counter, the limits, the next number
 * and the case. A rollback leaves no gap, and a refusal over the limit keeps the suspension it wrote.
 */
export function reserveCase(pool: Pool, wanted: Reservation): Promise<Reserved> {
  return transaction<Reserved>(pool, async (client) => {
    const { guildId } = wanted;
    await lockCounter(client, guildId);
    const existing = await findCaseByRequest(client, guildId, wanted.requestId);
    if (existing) return { status: 'duplicate', case: existing };
    const pending = await findPendingCase(client, wanted);
    if (pending) return { status: 'in_progress', number: pending.number };
    if (wanted.kind === 'ban' || wanted.kind === 'mute') {
      const open = await findOpenCase(client, wanted);
      if (open) return { status: 'open', number: open.number };
    }
    const { rule } = wanted;
    if (!rule) {
      const refused = await countOrRefuse(client, wanted);
      return refused ? { status: refused } : { status: 'reserved', case: await insertCase(client, wanted) };
    }
    const counted = await refuseRule(client, wanted, rule.postedAt);
    if ('status' in counted) return counted;
    const made = await insertCase(client, wanted);
    // The ban that reaches the limit is the last: no later window brings bans back.
    const stoppedBans = wanted.kind === 'ban' && counted.made + 1 >= wanted.punishments;
    if (stoppedBans) await stopBans(client, guildId, wanted.at);
    return { status: 'reserved', case: made, stoppedBans };
  });
}

export interface Settlement {
  readonly state: Exclude<CaseState, 'pending'>;
  readonly messageSent: boolean | null;
  /** Closes the case at `at`: a failed one, and an unknown ban or mute that is not in force. */
  readonly close?: { readonly at: Date; readonly as: CaseClosure | null };
  /** The actor is the case's author: settleCase names it from the row it wrote. */
  readonly audit: Omit<CaseAudit, 'actorKind' | 'actorId'>;
}

// The bot once the author erased their data, also when they did so while the call was out: their id stays out.
// A rule's case has no author: `insertCaseAudit` names the rule.
function authorOf({ authorId, authorErased }: ModerationCase): Pick<CaseAudit, 'actorKind' | 'actorId'> {
  return authorId === null || authorErased
    ? { actorKind: 'system', actorId: 'moderation.recovery' }
    : { actorKind: 'member', actorId: authorId };
}

/** Only for a case still pending, with its audit row: null when something else settled it. */
export function settleCase(
  pool: Pool,
  { guildId, number }: ModerationCase,
  { state, messageSent, close, audit }: Settlement,
): Promise<ModerationCase | null> {
  return transaction(pool, async (client) => {
    const settled = await one(
      client,
      `UPDATE empirebot.moderation_case
          SET state = $3, message_sent = coalesce($4, message_sent), closed_at = coalesce(closed_at, $5), closed_as = $6
        WHERE guild_id = $1 AND number = $2 AND state = 'pending'
        RETURNING ${CASE}`,
      [guildId, number, state, messageSent, close?.at ?? null, close?.as ?? null],
    );
    if (settled) await insertCaseAudit(client, settled, { ...audit, ...authorOf(settled) });
    return settled;
  });
}

/** Of a mute, whose message goes after the call. */
export async function setMessageSent(pool: Queryable, { guildId, number }: ModerationCase, sent: boolean) {
  await pool.query('UPDATE empirebot.moderation_case SET message_sent = $3 WHERE guild_id = $1 AND number = $2', [
    guildId,
    number,
    sent,
  ]);
}

/** Records who asks to undo, and why, on a case that stands. False when it no longer does. */
export async function requestUndo(
  pool: Queryable,
  { guildId, number }: ModerationCase,
  { by, reason }: { readonly by: string; readonly reason: string },
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE empirebot.moderation_case SET undo_by = $3, undo_reason = $4
      WHERE guild_id = $1 AND number = $2 AND ${OPEN} AND state <> 'pending'`,
    [guildId, number, by, reason],
  );
  return rowCount === 1;
}

/** After a refused call: the case stays open and nobody has asked. */
export async function clearUndo(pool: Queryable, { guildId, number }: ModerationCase): Promise<void> {
  await pool.query(
    'UPDATE empirebot.moderation_case SET undo_by = NULL, undo_reason = NULL WHERE guild_id = $1 AND number = $2',
    [guildId, number],
  );
}

/** Closes a ban or mute that stands, never a pending one, with its audit row when it has one. */
export function closeCase(
  pool: Pool,
  { guildId, number }: ModerationCase,
  { at, as, audit }: { readonly at: Date; readonly as: CaseClosure; readonly audit?: CaseAudit },
): Promise<boolean> {
  return transaction(pool, async (client) => {
    // A case told as not lifted that closes as replaced is told once more, as that.
    const closed = await one(
      client,
      `UPDATE empirebot.moderation_case
          SET closed_at = $3, closed_as = $4,
              expiry_alerted_at = CASE WHEN $4 <> 'replaced' THEN expiry_alerted_at END
        WHERE guild_id = $1 AND number = $2 AND closed_at IS NULL AND state <> 'pending' RETURNING ${CASE}`,
      [guildId, number, at, as],
    );
    if (closed && audit) await insertCaseAudit(client, closed, audit);
    return closed !== null;
  });
}

/** The audit row of an undo that did not happen. */
export async function recordUndoFailure(pool: Queryable, theCase: ModerationCase, audit: CaseAudit): Promise<void> {
  await insertCaseAudit(pool, theCase, audit);
}

/** Voids a warning, in one transaction with its audit row. False when it already was. */
export function voidCase(
  pool: Pool,
  { guildId, number }: ModerationCase,
  audit: CaseAudit & { readonly actorId: string },
): Promise<boolean> {
  return transaction(pool, async (client) => {
    const voided = await one(
      client,
      `UPDATE empirebot.moderation_case SET closed_as = 'voided', undo_by = $3, undo_reason = $4
        WHERE guild_id = $1 AND number = $2 AND kind = 'warn' AND closed_as IS NULL RETURNING ${CASE}`,
      [guildId, number, audit.actorId, audit.reason],
    );
    if (voided) await insertCaseAudit(client, voided, audit);
    return voided !== null;
  });
}

/** Pending cases made until `before`, of the servers the bot is in. */
export async function loadPendingCases(pool: Queryable, before: Date): Promise<ModerationCase[]> {
  const { rows } = await pool.query<ModerationCase>(
    `SELECT ${CASE} FROM empirebot.moderation_case
      WHERE state = 'pending' AND created_at <= $1
        AND guild_id IN (SELECT id FROM empirebot.guild WHERE left_at IS NULL)
      ORDER BY created_at`,
    [before],
  );
  return rows;
}

/** Temporary bans whose end passed by `at`, confirmed or not, of the servers the bot is in. A pending one is recovery's. */
export async function loadDueBans(pool: Queryable, at: Date): Promise<ModerationCase[]> {
  const { rows } = await pool.query<ModerationCase>(
    `SELECT ${CASE} FROM empirebot.moderation_case
      WHERE kind = 'ban' AND closed_at IS NULL AND state <> 'failed' AND state <> 'pending' AND ends_at <= $1
        AND guild_id IN (SELECT id FROM empirebot.guild WHERE left_at IS NULL)
      ORDER BY ends_at, number`,
    [at],
  );
  return rows;
}

/** What staff have not been told about a temporary ban. */
export interface UntoldBan {
  readonly guildId: string;
  readonly number: number;
  /** Null once the member erased their data. */
  readonly memberId: string | null;
  readonly problem: 'not_lifted' | 'replaced';
}

/** Still open an hour after its end, or closed with another ban in force: of the servers the bot is in. */
export async function loadUntoldBans(pool: Queryable, at: Date): Promise<UntoldBan[]> {
  const { rows } = await pool.query<UntoldBan>(
    `SELECT guild_id::text AS "guildId", number,
            CASE WHEN link_origin IS DISTINCT FROM 'erase' THEN target_id::text END AS "memberId",
            CASE WHEN closed_at IS NULL THEN 'not_lifted' ELSE 'replaced' END AS problem
       FROM empirebot.moderation_case
      WHERE kind = 'ban' AND expiry_alerted_at IS NULL
        AND (closed_as = 'replaced'
             OR (closed_at IS NULL AND state <> 'failed' AND ends_at <= $1::timestamptz - interval '1 hour'))
        AND guild_id IN (SELECT id FROM empirebot.guild WHERE left_at IS NULL)
      ORDER BY guild_id, number`,
    [at],
  );
  return rows;
}

/**
 * Marks them as told, in one transaction. A case told as not lifted gets its one `failure` row with `audit`; one that
 * closed meanwhile is left as it is.
 */
export function markBansTold(
  pool: Pool,
  told: readonly UntoldBan[],
  { at, audit }: { readonly at: Date; readonly audit: Omit<CaseAudit, 'reason'> },
): Promise<void> {
  return transaction(pool, async (client) => {
    for (const { guildId, number, problem } of told) {
      const marked = await one(
        client,
        `UPDATE empirebot.moderation_case SET expiry_alerted_at = $3
          WHERE guild_id = $1 AND number = $2 AND expiry_alerted_at IS NULL
            AND (closed_at IS NULL) = $4 RETURNING ${CASE}`,
        [guildId, number, at, problem === 'not_lifted'],
      );
      if (marked && problem === 'not_lifted') {
        await insertCaseAudit(client, marked, { ...audit, reason: marked.reason });
      }
    }
  });
}

/** Open bans and mutes of the servers the bot is in, module on or off. */
export async function loadCasesToReconcile(pool: Queryable): Promise<ModerationCase[]> {
  const { rows } = await pool.query<ModerationCase>(
    `SELECT ${CASE} FROM empirebot.moderation_case
      WHERE kind IN ('ban', 'mute') AND ${OPEN} AND state <> 'pending'
        AND guild_id IN (SELECT id FROM empirebot.guild WHERE left_at IS NULL)
      ORDER BY guild_id, number`,
  );
  return rows;
}

export interface CaseHistory {
  readonly totals: Readonly<Partial<Record<PunishmentKind, number>>>;
  /** Newest first. */
  readonly cases: readonly ModerationCase[];
}

/** One page of a member's cases, with the audit row of the read in the same transaction. */
export function readHistory(
  pool: Pool,
  { guildId, targetId, page, pageSize }: { guildId: string; targetId: string; page: number; pageSize: number },
  { actorId, capability }: { readonly actorId: string; readonly capability: string },
): Promise<CaseHistory> {
  return transaction(pool, async (client) => {
    const counted = await client.query<{ kind: PunishmentKind; total: number }>(
      `SELECT kind, count(*)::int AS total FROM empirebot.moderation_case
        WHERE guild_id = $1 AND target_id = $2 GROUP BY kind`,
      [guildId, targetId],
    );
    const { rows } = await client.query<ModerationCase>(
      `SELECT ${CASE} FROM empirebot.moderation_case WHERE guild_id = $1 AND target_id = $2
        ORDER BY number DESC LIMIT $3 OFFSET $4`,
      [guildId, targetId, pageSize, (page - 1) * pageSize],
    );
    await client.query(
      `INSERT INTO empirebot.audit_event (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome)
       VALUES ($1, 'member', $2, $3, 'member', $4, 'success')`,
      [guildId, actorId, capability, targetId],
    );
    return { totals: Object.fromEntries(counted.rows.map(({ kind, total }) => [kind, total])), cases: rows };
  });
}
