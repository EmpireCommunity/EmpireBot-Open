-- Until the panel is built, web serves only the two-factor verification page, so it loses every right that page does
-- not use; the panel's migration grants them again. Contracts: docs/contracts/runtime.md, "Database roles", and
-- panel.md, "First version: the verification page".
-- What web keeps: SELECT on guild, guild_role, member, member_role, guild_sync, permission_grant and
-- staff_verification; on staff_verification also DELETE and the INSERT of user_id.

REVOKE ALL ON
  empirebot.guild_channel,
  empirebot.audit_event,
  empirebot.guild_module,
  empirebot.guild_setting,
  empirebot.command_rule,
  empirebot.guild_alert_channel,
  empirebot.permission_revision
FROM empirebot_web;

REVOKE INSERT, UPDATE, DELETE ON empirebot.permission_grant FROM empirebot_web;

-- Helpers of the change records, which web no longer writes.
REVOKE EXECUTE ON FUNCTION empirebot.change_key(text, jsonb) FROM empirebot_web;
REVOKE EXECUTE ON FUNCTION empirebot.changed_setting_keys(jsonb, jsonb) FROM empirebot_web;

-- The database dates a verification: a web process that was broken into must not leave one that becomes valid later.
ALTER TABLE empirebot.staff_verification ALTER COLUMN verified_at SET DEFAULT now();
REVOKE INSERT, UPDATE ON empirebot.staff_verification FROM empirebot_web;
GRANT INSERT (user_id) ON empirebot.staff_verification TO empirebot_web;
