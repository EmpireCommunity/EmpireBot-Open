-- What the permission check needs beyond the base: a command rule that only overrides the cooldown, and one revision
-- per server of its grants and command rules. Contracts: docs/contracts/permissions.md and runtime.md.

ALTER TABLE empirebot.command_rule ALTER COLUMN effect DROP NOT NULL;
ALTER TABLE empirebot.command_rule
  ADD CONSTRAINT command_rule_says_something CHECK (effect IS NOT NULL OR cooldown_seconds IS NOT NULL);

-- Every writer of grants or command rules locks this row before them.
CREATE TABLE empirebot.permission_revision (
  guild_id bigint PRIMARY KEY REFERENCES empirebot.guild (id),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.permission_revision TO empirebot_bot;
GRANT SELECT, INSERT, UPDATE ON empirebot.permission_revision TO empirebot_web;
