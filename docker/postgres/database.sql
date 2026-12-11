-- Part 2, per database: everything that belongs to one database. Run it as a superuser, connected to that
-- database, after the roles exist (roles.sh). Plain SQL with no psql commands, so a test can send it as one
-- query to a new database. Safe to run again.
-- Contract: docs/contracts/runtime.md, "Database layout" and "Database roles".
-- No default privileges and no table grants here: grants live in the migration that creates each object, and the
-- rights on empirebot_jobs are granted by the migrate step (docs/contracts/jobs.md).

CREATE SCHEMA IF NOT EXISTS empirebot AUTHORIZATION empirebot_owner;
CREATE SCHEMA IF NOT EXISTS empirebot_jobs AUTHORIZATION empirebot_owner;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;

DO $$
DECLARE
  database name := current_database();
  login_role name;
BEGIN
  -- Only the owner role may create temporary tables; no application role may.
  EXECUTE format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', database);
  EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO empirebot_owner', database);

  FOREACH login_role IN ARRAY ARRAY['empirebot_migrator', 'empirebot_bot', 'empirebot_web']::name[] LOOP
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', database, login_role);
    EXECUTE format('ALTER ROLE %I IN DATABASE %I SET search_path = empirebot', login_role, database);
    EXECUTE format(
      'ALTER ROLE %I IN DATABASE %I SET statement_timeout = %L',
      login_role, database, CASE login_role WHEN 'empirebot_migrator' THEN '10min' ELSE '15s' END
    );
  END LOOP;
END
$$;
