-- Staff suspension: who is refused every sensitive capability of a server, after going over the punishment limit.
-- Contracts: docs/contracts/moderation.md, "Limit and suspension". authorize reads it, so it is a table of the core.
-- web gets no right: it runs no authorize yet (docs/contracts/runtime.md, "Database roles").
CREATE TABLE empirebot.staff_suspension (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  -- No reference to member: a suspension stays after the member leaves.
  user_id bigint NOT NULL,
  suspended_at timestamptz NOT NULL DEFAULT now(),
  lifted_at timestamptz,
  lifted_by bigint,
  -- When the alert to the owner was done with.
  announced_at timestamptz,
  PRIMARY KEY (guild_id, user_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.staff_suspension TO empirebot_bot;
