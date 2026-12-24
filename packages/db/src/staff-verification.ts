import type { FactRole, GrantEntry } from '@empirecommunity/bot-contracts';

import type { Pool } from './connection.js';
import { personFilter } from './person.js';
import { transaction } from './transaction.js';

/**
 * What the two-factor verification page reads and writes, with the rights of web
 * (docs/contracts/panel.md, "First version: the verification page").
 */

/** A fresh server the bot is in that lists the person, with what decides what they hold there. */
export interface StaffServer {
  readonly guildId: string;
  readonly ownerId: string;
  /** Those of the person. */
  readonly roleIds: readonly string[];
  /** @everyone and the roles of the person. */
  readonly roles: readonly FactRole[];
  /** The grants of the capabilities asked about, to any role. */
  readonly grants: readonly GrantEntry[];
}

export interface StaffFacts {
  /** Some server the bot is in is not fresh: what it would say is unknown. */
  readonly unfresh: boolean;
  readonly servers: readonly StaffServer[];
}

// One statement, so that every part is of the same moment. Fresh as in the permission check.
const FACTS = `
WITH server AS (
  SELECT g.id, g.owner_id,
         coalesce(s.state = 'fresh' AND s.synced_at IS NOT NULL AND s.heartbeat_at > now() - interval '60 seconds',
                  false) AS fresh
    FROM empirebot.guild g
    LEFT JOIN empirebot.guild_sync s ON s.guild_id = g.id
   WHERE g.left_at IS NULL
)
SELECT
  EXISTS (SELECT 1 FROM server WHERE NOT fresh) AS unfresh,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'guildId', v.id::text,
      'ownerId', v.owner_id::text,
      'roleIds', ARRAY(SELECT r.role_id::text FROM empirebot.member_role r
                        WHERE r.guild_id = v.id AND r.user_id = m.user_id),
      'roles', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                         'roleId', o.role_id::text, 'position', o.position,
                         'permissions', o.permissions::text, 'managed', o.managed)), '[]')
                  FROM empirebot.guild_role o
                 WHERE o.guild_id = v.id
                   AND (o.role_id = v.id OR o.role_id IN (SELECT r.role_id FROM empirebot.member_role r
                                                           WHERE r.guild_id = v.id AND r.user_id = m.user_id))),
      'grants', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                          'roleId', p.role_id::text, 'capability', p.capability, 'effect', p.effect)), '[]')
                   FROM empirebot.permission_grant p
                  WHERE p.guild_id = v.id AND p.capability = ANY($2::text[])))), '[]')
     FROM server v
     JOIN empirebot.member m ON m.guild_id = v.id AND m.user_id = $1 AND m.left_at IS NULL
    WHERE v.fresh) AS servers`;

// A verification is of a person, not of a server. Throws rather than name anything but one id.
const of = (userId: string) => personFilter({ guildId: '', userId }, { perServer: false });

export async function loadStaffFacts(
  pool: Pick<Pool, 'query'>,
  userId: string,
  capabilities: readonly string[],
): Promise<StaffFacts> {
  const { rows } = await pool.query<StaffFacts>(FACTS, [...of(userId).values, [...capabilities]]);
  const [facts] = rows;
  if (!facts) throw new Error('the query of the eligibility check returned nothing');
  return facts;
}

/**
 * Records that the person signed in with two-factor now, by the clock of the database. A renewal replaces the row in
 * one transaction, so that a failed one keeps the old.
 */
export async function recordStaffVerification(pool: Pool, userId: string): Promise<void> {
  const { where, values } = of(userId);
  await transaction(pool, async (client) => {
    await client.query(`DELETE FROM empirebot.staff_verification WHERE ${where}`, [...values]);
    // A sign-in of the same person at the same moment already left a record as new as this one.
    await client.query('INSERT INTO empirebot.staff_verification (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [
      ...values,
    ]);
  });
}

/** Whether there was one to remove. */
export async function removeStaffVerification(pool: Pick<Pool, 'query'>, userId: string): Promise<boolean> {
  const { where, values } = of(userId);
  const { rowCount } = await pool.query(`DELETE FROM empirebot.staff_verification WHERE ${where}`, [...values]);
  return rowCount === 1;
}
