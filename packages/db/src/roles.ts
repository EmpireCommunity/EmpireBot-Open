import type { Pool } from './connection.js';

/** Created by whoever operates the database, never by a migration (docs/contracts/runtime.md, "Database roles"). */
export const OWNER_ROLE = 'empirebot_owner';
export const BOT_ROLE = 'empirebot_bot';
const MIGRATOR_ROLE = 'empirebot_migrator';

export class ElevatedRoleError extends Error {
  readonly code = 'elevated_role';

  constructor() {
    super('this process connects with an application role, not with one that can change the database structure');
    this.name = 'ElevatedRoleError';
  }
}

// Membership in any of these reaches beyond what an application role may do: the structure, the server's files and
// programs, or every row.
const FORBIDDEN_MEMBERSHIPS = [
  OWNER_ROLE,
  MIGRATOR_ROLE,
  'pg_read_server_files',
  'pg_write_server_files',
  'pg_execute_server_program',
  'pg_read_all_data',
  'pg_write_all_data',
];

/** bot and web refuse to run with a role that is superuser, has role attributes or one of the memberships above. */
// docs/contracts/runtime.md, "Database logs".
const QUIET_LOG: Readonly<Record<string, string>> = {
  log_error_verbosity: 'terse',
  log_min_error_statement: 'panic',
  log_parameter_max_length: '0',
  log_parameter_max_length_on_error: '0',
};

/** The settings by which the database would write the rows of a failed statement into its log. */
export async function loudLogSettings(db: Pick<Pool, 'query'>): Promise<string[]> {
  const { rows } = await db.query<{ name: string; value: string }>(
    'SELECT name, current_setting(name) AS value FROM unnest($1::text[]) AS name',
    [Object.keys(QUIET_LOG)],
  );
  return rows.filter(({ name, value }) => QUIET_LOG[name] !== value).map(({ name }) => name);
}

export async function assertApplicationRole(pool: Pick<Pool, 'query'>): Promise<void> {
  const { rows } = await pool.query<{ elevated: boolean }>(
    `SELECT me.rolsuper OR me.rolcreatedb OR me.rolcreaterole OR me.rolreplication OR me.rolbypassrls
            OR EXISTS (SELECT FROM pg_catalog.pg_roles AS other
                        WHERE other.rolname = ANY($1) AND pg_catalog.pg_has_role(me.oid, other.oid, 'MEMBER')) AS elevated
       FROM pg_catalog.pg_roles AS me WHERE me.rolname = current_user`,
    [FORBIDDEN_MEMBERSHIPS],
  );
  if (rows[0]?.elevated !== false) throw new ElevatedRoleError();
}
