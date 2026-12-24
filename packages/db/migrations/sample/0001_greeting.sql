-- requires: shared/0005
-- The table of the sample module: how often each member used its command, so that the member data flow has a module
-- table to export, erase and purge (docs/contracts/module.md, "Sample module"). Never part of the shared series.

CREATE TABLE empirebot.sample_greeting (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  user_id bigint NOT NULL,
  greetings integer NOT NULL DEFAULT 1,
  greeted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, user_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.sample_greeting TO empirebot_bot;
