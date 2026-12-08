-- Base tables of phase 0: the Discord mirror, configuration, authorization and the change records.
-- Contracts: docs/contracts/data.md and runtime.md. Roles and schemas exist before this file runs.
-- Rules: grants live here, one table at a time, with no default privileges; no application role owns anything.
-- Foreign keys to guild have no cascade: removing a server deletes in an explicit order. member_role cascades with its
-- member. Configuration does not reference the mirrored roles and channels, so a resync cannot delete it.

GRANT USAGE ON SCHEMA empirebot TO empirebot_bot, empirebot_web;

-- Discord mirror ------------------------------------------------------------------------------------------------------

CREATE TABLE empirebot.guild (
  id bigint PRIMARY KEY,
  name text NOT NULL,
  owner_id bigint NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz,
  purge_after timestamptz
);

CREATE TABLE empirebot.guild_role (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  role_id bigint NOT NULL,
  name text NOT NULL,
  position integer NOT NULL,
  permissions numeric(40, 0) NOT NULL CHECK (permissions >= 0),
  managed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (guild_id, role_id)
);

CREATE TABLE empirebot.guild_channel (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  channel_id bigint NOT NULL,
  parent_id bigint,
  type integer NOT NULL,
  position integer NOT NULL,
  name text,
  hidden boolean NOT NULL DEFAULT false,
  -- Role overwrites only; ids and permission bits as strings.
  overwrites jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(overwrites) = 'array'),
  PRIMARY KEY (guild_id, channel_id),
  -- A hidden channel is never kept by name.
  CHECK (hidden = (name IS NULL))
);

CREATE TABLE empirebot.guild_sync (
  guild_id bigint PRIMARY KEY REFERENCES empirebot.guild (id),
  state text NOT NULL DEFAULT 'stale' CHECK (state IN ('stale', 'syncing', 'fresh')),
  synced_at timestamptz,
  heartbeat_at timestamptz,
  fresh_at timestamptz
);

CREATE TABLE empirebot.member (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  user_id bigint NOT NULL,
  locale text,
  gender text,
  joined_at timestamptz,
  left_at timestamptz,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE empirebot.member_role (
  guild_id bigint NOT NULL,
  user_id bigint NOT NULL,
  role_id bigint NOT NULL,
  PRIMARY KEY (guild_id, user_id, role_id),
  FOREIGN KEY (guild_id, user_id) REFERENCES empirebot.member (guild_id, user_id) ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.guild TO empirebot_bot;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.guild_role TO empirebot_bot;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.guild_channel TO empirebot_bot;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.guild_sync TO empirebot_bot;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.member TO empirebot_bot;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.member_role TO empirebot_bot;
GRANT SELECT ON empirebot.guild TO empirebot_web;
GRANT SELECT ON empirebot.guild_role TO empirebot_web;
GRANT SELECT ON empirebot.guild_channel TO empirebot_web;
GRANT SELECT ON empirebot.guild_sync TO empirebot_web;
GRANT SELECT ON empirebot.member TO empirebot_web;
GRANT SELECT ON empirebot.member_role TO empirebot_web;

-- Audit and change notices --------------------------------------------------------------------------------------------

-- No foreign key: the delete triggers write while a server is being removed, and these rows go last.
-- Actor and target ids are text because a pseudonym replaces the id.
CREATE TABLE empirebot.audit_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  producer text NOT NULL DEFAULT current_user,
  at timestamptz NOT NULL DEFAULT now(),
  guild_id bigint NOT NULL,
  actor_kind text NOT NULL,
  actor_id text,
  action text NOT NULL,
  target_kind text,
  target_id text,
  outcome text NOT NULL CHECK (outcome IN ('success', 'denied', 'failure')),
  reason text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX audit_event_guild_idx ON empirebot.audit_event (guild_id, id);
CREATE INDEX audit_event_actor_idx ON empirebot.audit_event (guild_id, actor_id);
CREATE INDEX audit_event_target_idx ON empirebot.audit_event (guild_id, target_id);
CREATE INDEX audit_event_at_idx ON empirebot.audit_event (at);

-- Insert and read only, and never id, producer or at: the database fills them.
GRANT SELECT ON empirebot.audit_event TO empirebot_bot, empirebot_web;
GRANT INSERT (guild_id, actor_kind, actor_id, action, target_kind, target_id, outcome, reason, detail)
  ON empirebot.audit_event TO empirebot_bot, empirebot_web;

CREATE TABLE empirebot.change_notice (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  guild_id bigint NOT NULL,
  table_name text NOT NULL,
  operation text NOT NULL,
  -- Enough to classify and write the alert after the row is gone. No person id and no setting value.
  key jsonb NOT NULL,
  db_role text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX change_notice_guild_idx ON empirebot.change_notice (guild_id, id);

-- Only the trigger below writes notices.
GRANT SELECT, DELETE ON empirebot.change_notice TO empirebot_bot;

-- A row that names the database as actor comes only from a trigger of a recorded table: written directly, it would be a
-- forged record. The depth is 1 for a direct insert and 2 or more from such a trigger. The application roles create no
-- trigger and no table, so they cannot raise it.
CREATE FUNCTION empirebot.refuse_forged_audit() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.actor_kind = 'database' AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'only a change record names the database as actor' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

REVOKE EXECUTE ON FUNCTION empirebot.refuse_forged_audit() FROM PUBLIC;

CREATE TRIGGER refuse_forged BEFORE INSERT ON empirebot.audit_event
  FOR EACH ROW EXECUTE FUNCTION empirebot.refuse_forged_audit();

-- Change record functions ---------------------------------------------------------------------------------------------

-- What identifies a row of a recorded table, without its server.
CREATE FUNCTION empirebot.change_key(table_name text, record jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE table_name
    WHEN 'permission_grant' THEN
      jsonb_build_object('roleId', record ->> 'role_id', 'capability', record ->> 'capability')
    WHEN 'command_rule' THEN
      jsonb_build_object('commandKey', record ->> 'command_key', 'subjectType', record ->> 'subject_type',
                         'subjectId', record ->> 'subject_id')
    ELSE
      jsonb_build_object('moduleId', record ->> 'module_id')
  END
$$;

-- The names, never the values, of the settings keys that differ.
CREATE FUNCTION empirebot.changed_setting_keys(old_data jsonb, new_data jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(name ORDER BY name), '[]'::jsonb)
    FROM (
      SELECT jsonb_object_keys(coalesce(old_data, '{}'::jsonb)) AS name
      UNION
      SELECT jsonb_object_keys(coalesce(new_data, '{}'::jsonb))
    ) AS names
   WHERE coalesce(old_data, '{}'::jsonb) -> name IS DISTINCT FROM coalesce(new_data, '{}'::jsonb) -> name
$$;

-- A new column of permission_grant, command_rule or guild_module lands in the recorded detail, which takes every column
-- but the author and the time (guild_setting records names of settings only). Rule for all four recorded tables: a new
-- column is never the id of a person nor free text.
-- SECURITY INVOKER, so that producer is the database role that really made the change.
CREATE FUNCTION empirebot.record_change_audit() RETURNS trigger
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

-- SECURITY DEFINER, so that no application role needs INSERT on change_notice.
CREATE FUNCTION empirebot.record_change_notice() RETURNS trigger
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
  END IF;

  -- session_user is the login role; current_user here would be the owner.
  INSERT INTO empirebot.change_notice (guild_id, table_name, operation, key, db_role)
  VALUES ((current_row ->> 'guild_id')::bigint, TG_TABLE_NAME, lower(TG_OP), notice_key, session_user);
  RETURN NULL;
END
$$;

-- PostgreSQL grants EXECUTE to PUBLIC by default. Creating a trigger needs that right, so nobody can attach these
-- functions to a table of its own. The two helpers run inside the audit function, which runs as the invoker.
REVOKE EXECUTE ON FUNCTION empirebot.record_change_audit() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION empirebot.record_change_notice() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION empirebot.change_key(text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION empirebot.changed_setting_keys(jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION empirebot.change_key(text, jsonb) TO empirebot_bot, empirebot_web;
GRANT EXECUTE ON FUNCTION empirebot.changed_setting_keys(jsonb, jsonb) TO empirebot_bot, empirebot_web;

-- Configuration and authorization -------------------------------------------------------------------------------------

CREATE TABLE empirebot.guild_module (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  module_id text NOT NULL,
  enabled boolean NOT NULL,
  updated_by bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, module_id)
);

CREATE TABLE empirebot.guild_setting (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  module_id text NOT NULL,
  schema_version integer NOT NULL,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  revision integer NOT NULL DEFAULT 1,
  updated_by bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, module_id)
);

CREATE TABLE empirebot.permission_grant (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  role_id bigint NOT NULL,
  capability text NOT NULL,
  effect text NOT NULL CHECK (effect IN ('allow', 'deny')),
  PRIMARY KEY (guild_id, role_id, capability)
);

CREATE TABLE empirebot.command_rule (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  command_key text NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('role', 'channel')),
  subject_id bigint NOT NULL,
  effect text NOT NULL CHECK (effect IN ('allow', 'deny')),
  cooldown_seconds integer CHECK (cooldown_seconds >= 0),
  PRIMARY KEY (guild_id, command_key, subject_type, subject_id)
);

CREATE TRIGGER record_audit AFTER INSERT OR UPDATE OR DELETE ON empirebot.guild_module
  FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_audit();
CREATE TRIGGER record_notice AFTER INSERT OR UPDATE OR DELETE ON empirebot.guild_module
  FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_notice();
CREATE TRIGGER record_audit AFTER INSERT OR UPDATE OR DELETE ON empirebot.guild_setting
  FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_audit();
CREATE TRIGGER record_notice AFTER INSERT OR UPDATE OR DELETE ON empirebot.guild_setting
  FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_notice();
CREATE TRIGGER record_audit AFTER INSERT OR UPDATE OR DELETE ON empirebot.permission_grant
  FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_audit();
CREATE TRIGGER record_notice AFTER INSERT OR UPDATE OR DELETE ON empirebot.permission_grant
  FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_notice();
CREATE TRIGGER record_audit AFTER INSERT OR UPDATE OR DELETE ON empirebot.command_rule
  FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_audit();
CREATE TRIGGER record_notice AFTER INSERT OR UPDATE OR DELETE ON empirebot.command_rule
  FOR EACH ROW EXECUTE FUNCTION empirebot.record_change_notice();

GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.guild_module TO empirebot_bot, empirebot_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.guild_setting TO empirebot_bot, empirebot_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.permission_grant TO empirebot_bot, empirebot_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.command_rule TO empirebot_bot, empirebot_web;

CREATE TABLE empirebot.guild_alert_channel (
  guild_id bigint PRIMARY KEY REFERENCES empirebot.guild (id),
  channel_id bigint NOT NULL
);

-- Written by bot only: the panel cannot move the alerts.
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.guild_alert_channel TO empirebot_bot;
GRANT SELECT ON empirebot.guild_alert_channel TO empirebot_web;

CREATE TABLE empirebot.member_block (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  -- No reference to member: a block stays after the member leaves.
  user_id bigint NOT NULL,
  reason text NOT NULL,
  author_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  PRIMARY KEY (guild_id, user_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.member_block TO empirebot_bot;

-- One row per person, not per server.
CREATE TABLE empirebot.staff_verification (
  user_id bigint PRIMARY KEY,
  verified_at timestamptz NOT NULL
);

GRANT SELECT, DELETE ON empirebot.staff_verification TO empirebot_bot;
GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.staff_verification TO empirebot_web;
