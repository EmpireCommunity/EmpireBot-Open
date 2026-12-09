import type { DeniedAttempt } from '@empirecommunity/bot-contracts';

import type { Pool } from './connection.js';

/** One audit row for a refused attempt. The database fills id, producer and time. */
export async function insertDeniedAttempt(pool: Pick<Pool, 'query'>, attempt: DeniedAttempt): Promise<void> {
  const { guildId, actorKind, actorId, capability, target, roleId, reason, repeats } = attempt;
  const detail = JSON.stringify({ roleId, repeats });
  await pool.query(
    `INSERT INTO empirebot.audit_event
       (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome, reason, detail)
     VALUES ($1, $2, $3, $4, $5, $6, 'denied', $7, $8)`,
    [guildId, actorKind, actorId, capability, target?.kind ?? null, target?.id ?? null, reason, detail],
  );
}
