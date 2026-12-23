-- A writer of grants or command rules is refused when the revision moved since it read them. A role that can write the
-- revision must not be able to move it back, which would revive an old reading (docs/contracts/permissions.md).
CREATE FUNCTION empirebot.keep_revision_growing() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revision <> 0 THEN
      RAISE EXCEPTION 'a permission revision starts at 0' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  -- One step at a time, so that nobody takes it to the end of its range either.
  ELSIF NEW.guild_id <> OLD.guild_id OR NEW.revision NOT IN (OLD.revision, OLD.revision + 1) THEN
    RAISE EXCEPTION 'a permission revision only grows by one' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

REVOKE EXECUTE ON FUNCTION empirebot.keep_revision_growing() FROM PUBLIC;

CREATE TRIGGER keep_growing BEFORE INSERT OR UPDATE ON empirebot.permission_revision
  FOR EACH ROW EXECUTE FUNCTION empirebot.keep_revision_growing();
