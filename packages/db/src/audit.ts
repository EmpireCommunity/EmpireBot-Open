import type { AuditEntry, DeniedAttempt, StaffAudit } from '@empirecommunity/bot-contracts';

import type { Pool } from './connection.js';

/** One audit row for each thing a staff member changed. Called inside the transaction of the change. */
export async function insertStaffActions(
  client: Pick<Pool, 'query'>,
  { guildId, actorKind, actorId, action }: StaffAudit,
  entries: readonly AuditEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  await client.query(
    `INSERT INTO empirebot.audit_event
       (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome, reason, detail)
     SELECT $1, $2, $3, $4, "targetKind", "targetId", 'success', reason, coalesce(detail, '{}')
       FROM jsonb_to_recordset($5::jsonb) AS e("targetKind" text, "targetId" text, reason text, detail jsonb)`,
    [guildId, actorKind, actorId, action, JSON.stringify(entries)],
  );
}

/** One audit row for a refused attempt. The database fills id, producer and time. */
export async function insertDeniedAttempt(pool: Pick<Pool, 'query'>, attempt: DeniedAttempt): Promise<void> {
  const { guildId, actorKind, actorId, capability, target, roleId, reason, repeats } = attempt;
  const detail = JSON.stringify({ ...attempt.detail, roleId, repeats });
  await pool.query(
    `INSERT INTO empirebot.audit_event
       (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome, reason, detail)
     VALUES ($1, $2, $3, $4, $5, $6, 'denied', $7, $8)`,
    [guildId, actorKind, actorId, capability, target?.kind ?? null, target?.id ?? null, reason, detail],
  );
}

/** One audit row for messages a rule of the bot deleted without punishing anyone. */
export async function insertRuleDeletion(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  rule: string,
  userId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO empirebot.audit_event (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome)
     VALUES ($1, 'system', $2, 'automod.delete', 'member', $3, 'success')`,
    [guildId, rule, userId],
  );
}
