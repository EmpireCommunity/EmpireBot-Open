import type { Pool } from './connection.js';

/** Created by whoever operates the database, never by a migration (docs/contracts/runtime.md, "Database roles"). */
export const OWNER_ROLE = 'empirebot_owner';
export const BOT_ROLE = 'empirebot_bot';

export class ElevatedRoleError extends Error {
  readonly code = 'elevated_role';

  constructor() {
    super('this process connects with an application role, not with one that can change the database structure');
    this.name = 'ElevatedRoleError';
  }
}

/** bot and web refuse to run with a role that is superuser, has role attributes or is a member of the owner role. */
export async function assertApplicationRole(pool: Pick<Pool, 'query'>): Promise<void> {
  const { rows } = await pool.query<{ elevated: boolean }>(
    `SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
            OR pg_catalog.pg_has_role(oid, $1, 'MEMBER') AS elevated
       FROM pg_catalog.pg_roles WHERE rolname = current_user`,
    [OWNER_ROLE],
  );
  if (rows[0]?.elevated !== false) throw new ElevatedRoleError();
}
