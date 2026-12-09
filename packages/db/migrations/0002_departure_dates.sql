-- The database sets the departure dates of a server: the guard of purge_audit is worth nothing if its caller can.
-- Contract: docs/contracts/runtime.md, "Server departure dates".

-- One row, written by migrate from MEMBER_GRACE_DAYS.
CREATE TABLE empirebot.retention_setting (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  member_grace_days integer NOT NULL CHECK (member_grace_days BETWEEN 1 AND 3650)
);

INSERT INTO empirebot.retention_setting (member_grace_days) VALUES (30);

GRANT SELECT ON empirebot.retention_setting TO empirebot_bot;

CREATE FUNCTION empirebot.set_departure_dates() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  grace integer;
BEGIN
  IF NEW.left_at IS NULL THEN
    NEW.purge_after := NULL;
  ELSIF TG_OP = 'UPDATE' AND OLD.left_at IS NOT NULL THEN
    NEW.left_at := OLD.left_at;
    NEW.purge_after := OLD.purge_after;
  ELSE
    SELECT member_grace_days INTO STRICT grace FROM empirebot.retention_setting;
    NEW.left_at := now();
    NEW.purge_after := NEW.left_at + make_interval(days => grace);
  END IF;
  RETURN NEW;
END
$$;

REVOKE EXECUTE ON FUNCTION empirebot.set_departure_dates() FROM PUBLIC;

CREATE TRIGGER set_departure_dates BEFORE INSERT OR UPDATE ON empirebot.guild
  FOR EACH ROW EXECUTE FUNCTION empirebot.set_departure_dates();

-- By column from here on: never purge_after.
REVOKE INSERT, UPDATE ON empirebot.guild FROM empirebot_bot;
GRANT INSERT (id, name, owner_id, joined_at, left_at) ON empirebot.guild TO empirebot_bot;
GRANT UPDATE (name, owner_id, joined_at, left_at) ON empirebot.guild TO empirebot_bot;
