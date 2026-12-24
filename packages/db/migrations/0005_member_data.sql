-- Member data: privacy requests, deletion tombstones and the two functions that pseudonymize and purge the audit log.
-- Contracts: docs/contracts/data.md and runtime.md, "Audit functions".

-- Privacy requests and tombstones -------------------------------------------------------------------------------------

-- No foreign key to guild: a tombstone outlives the server, and a request is removed with it by name.
CREATE TABLE empirebot.privacy_request (
  -- Random, and short enough to travel in a custom id. It is only a name: every use checks who, where and when.
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{22}$'),
  guild_id bigint NOT NULL,
  user_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('export', 'erase')),
  status text NOT NULL CHECK (status IN ('awaiting_confirmation', 'pending', 'done', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX privacy_request_member_idx ON empirebot.privacy_request (guild_id, user_id, kind, created_at);
CREATE INDEX privacy_request_status_idx ON empirebot.privacy_request (status, created_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.privacy_request TO empirebot_bot;

CREATE TABLE empirebot.deletion_tombstone (
  guild_id bigint NOT NULL,
  user_id bigint NOT NULL,
  scope text NOT NULL DEFAULT 'member' CHECK (scope = 'member'),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, user_id, scope, at)
);

CREATE INDEX deletion_tombstone_at_idx ON empirebot.deletion_tombstone (at);

GRANT SELECT, INSERT, DELETE ON empirebot.deletion_tombstone TO empirebot_bot;

-- Audit functions -----------------------------------------------------------------------------------------------------

-- The only way an audit row changes. The caller computes the pseudonym: the key never reaches the database. The reason
-- of a row that names the member goes too: it is free text about them or written by them.
CREATE FUNCTION empirebot.pseudonymize_audit(p_guild bigint, p_user bigint, p_pseudonym text) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  changed integer;
BEGIN
  IF p_guild IS NULL OR p_user IS NULL OR p_pseudonym IS NULL OR p_pseudonym !~ '^p:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'pseudonymize_audit refuses these arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE empirebot.audit_event
     SET actor_id = CASE WHEN actor_kind IN ('member', 'panel') AND actor_id = p_user::text
                         THEN p_pseudonym ELSE actor_id END,
         target_id = CASE WHEN target_kind = 'member' AND target_id = p_user::text THEN p_pseudonym ELSE target_id END,
         reason = NULL
   WHERE guild_id = p_guild
     AND ((actor_kind IN ('member', 'panel') AND actor_id = p_user::text)
          OR (target_kind = 'member' AND target_id = p_user::text));
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed;
END
$$;

-- With null, removes audit rows older than 1 year by this clock. With a server whose grace has passed, removes the
-- last of it: its audit rows, its notices and its row, and only once nothing else of it is left. So no role removes a
-- server before its time, and no forgotten table is left behind. Returns how many audit rows went.
CREATE FUNCTION empirebot.purge_audit(p_guild bigint) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  departed timestamptz;
  due timestamptz;
  held record;
  left_over boolean;
  removed integer;
BEGIN
  IF p_guild IS NULL THEN
    DELETE FROM empirebot.audit_event WHERE at < now() - interval '1 year';
    GET DIAGNOSTICS removed = ROW_COUNT;
    RETURN removed;
  END IF;

  SELECT left_at, purge_after INTO departed, due FROM empirebot.guild WHERE id = p_guild FOR UPDATE;
  IF NOT FOUND OR departed IS NULL OR due IS NULL OR due > now() THEN
    RAISE EXCEPTION 'this server is not due for a purge' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  -- Every table that names a server, modules included. A tombstone stays: it is what redoes a deletion after a restore.
  FOR held IN
    SELECT n.nspname AS namespace, c.relname AS name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
     WHERE n.nspname = 'empirebot' AND c.relkind IN ('r', 'p') AND a.attname = 'guild_id' AND NOT a.attisdropped
       AND c.relname NOT IN ('audit_event', 'change_notice', 'deletion_tombstone')
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I WHERE guild_id = $1)', held.namespace, held.name)
      INTO left_over USING p_guild;
    IF left_over THEN
      RAISE EXCEPTION 'rows of this server are left in %', held.name USING ERRCODE = 'foreign_key_violation';
    END IF;
  END LOOP;

  DELETE FROM empirebot.audit_event WHERE guild_id = p_guild;
  GET DIAGNOSTICS removed = ROW_COUNT;
  DELETE FROM empirebot.change_notice WHERE guild_id = p_guild;
  DELETE FROM empirebot.guild WHERE id = p_guild;
  RETURN removed;
END
$$;

-- PostgreSQL grants EXECUTE to PUBLIC by default.
REVOKE EXECUTE ON FUNCTION empirebot.pseudonymize_audit(bigint, bigint, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION empirebot.purge_audit(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION empirebot.pseudonymize_audit(bigint, bigint, text) TO empirebot_bot;
GRANT EXECUTE ON FUNCTION empirebot.purge_audit(bigint) TO empirebot_bot;

-- From here on a server row goes only through purge_audit, which checks that its grace has passed.
REVOKE DELETE ON empirebot.guild FROM empirebot_bot;

-- Change records of settings -----------------------------------------------------------------------------------------

-- The schema version of a setting alone decides how the rest is read, so a change of it is announced whatever keys
-- changed with it: in an update, or by removing the row and writing it again. For the second, the record of a removal
-- keeps the version, and the notice of the next insert compares with it. That record is in the audit log, which the
-- application roles cannot rewrite, so it outlives the posted notices.

-- Both as in 0001 but for that. Replacing keeps the owner and the rights.
CREATE OR REPLACE FUNCTION empirebot.record_change_audit() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- The author and the time of the change are not part of what changed, and are never recorded here.
  ignored constant text[] := ARRAY['updated_by', 'updated_at'];
  key_columns constant text[] :=
    ARRAY['guild_id', 'module_id', 'role_id', 'capability', 'command_key', 'subject_type', 'subject_id'];
  old_row jsonb;
  new_row jsonb;
  current_row jsonb;
  row_key jsonb;
  record_detail jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_row := to_jsonb(OLD) - ignored;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_row := to_jsonb(NEW) - ignored;
  END IF;
  current_row := coalesce(new_row, old_row);
  row_key := empirebot.change_key(TG_TABLE_NAME, current_row);

  IF TG_OP = 'UPDATE' THEN
    IF old_row = new_row THEN
      RETURN NULL;
    END IF;
    -- A row never moves to another server or key: that is a delete and an insert, each recorded.
    IF old_row -> 'guild_id' IS DISTINCT FROM new_row -> 'guild_id'
       OR empirebot.change_key(TG_TABLE_NAME, old_row) <> row_key THEN
      RAISE EXCEPTION 'the key of a recorded row cannot change' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'guild_setting' THEN
    record_detail := jsonb_build_object(
      'key', row_key,
      'revision', current_row -> 'revision',
      'schemaVersion', current_row -> 'schema_version',
      'changedKeys', empirebot.changed_setting_keys(old_row -> 'data', new_row -> 'data'));
  ELSE
    record_detail := jsonb_build_object('key', row_key, 'old', old_row - key_columns, 'new', new_row - key_columns);
  END IF;

  INSERT INTO empirebot.audit_event (guild_id, actor_kind, action, target_kind, target_id, outcome, detail)
  VALUES (
    (current_row ->> 'guild_id')::bigint,
    'database',
    TG_TABLE_NAME || '.' || lower(TG_OP),
    TG_TABLE_NAME,
    coalesce(current_row ->> 'role_id', current_row ->> 'command_key', current_row ->> 'module_id'),
    'success',
    record_detail);
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION empirebot.record_change_notice() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ignored constant text[] := ARRAY['updated_by', 'updated_at'];
  old_row jsonb;
  new_row jsonb;
  current_row jsonb;
  notice_key jsonb;
  earlier_version jsonb;
BEGIN
  IF TG_TABLE_SCHEMA <> 'empirebot'
     OR TG_TABLE_NAME NOT IN ('permission_grant', 'command_rule', 'guild_setting', 'guild_module') THEN
    RAISE EXCEPTION 'change notices are not recorded for this table' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP <> 'INSERT' THEN
    old_row := to_jsonb(OLD) - ignored;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_row := to_jsonb(NEW) - ignored;
  END IF;
  IF TG_OP = 'UPDATE' AND old_row = new_row THEN
    RETURN NULL;
  END IF;

  current_row := coalesce(new_row, old_row);
  notice_key := empirebot.change_key(TG_TABLE_NAME, current_row);
  IF TG_TABLE_NAME = 'guild_setting' THEN
    notice_key := notice_key || jsonb_build_object(
      'changedKeys', empirebot.changed_setting_keys(old_row -> 'data', new_row -> 'data'));
    IF TG_OP = 'INSERT' THEN
      SELECT detail -> 'schemaVersion' INTO earlier_version
        FROM empirebot.audit_event
       WHERE guild_id = (current_row ->> 'guild_id')::bigint AND target_id = current_row ->> 'module_id'
         AND actor_kind = 'database' AND action = 'guild_setting.delete'
       ORDER BY id DESC
       LIMIT 1;
    ELSIF TG_OP = 'UPDATE' THEN
      earlier_version := old_row -> 'schema_version';
    END IF;
    -- Null when there is no version to compare with.
    IF earlier_version <> new_row -> 'schema_version' THEN
      notice_key := notice_key || jsonb_build_object('versionChanged', true);
    END IF;
  END IF;

  -- session_user is the login role; current_user here would be the owner.
  INSERT INTO empirebot.change_notice (guild_id, table_name, operation, key, db_role)
  VALUES ((current_row ->> 'guild_id')::bigint, TG_TABLE_NAME, lower(TG_OP), notice_key, session_user);
  RETURN NULL;
END
$$;
