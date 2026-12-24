-- The message log, what automod keeps of a server, cases made by a rule and how long a message is kept.
-- Contracts: docs/contracts/messages.md, "Tables", and data.md, "Tables of messages". Of the application roles only
-- bot gets a right on these tables.

CREATE TABLE empirebot.message_log_message (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  message_id bigint NOT NULL,
  channel_id bigint NOT NULL,
  -- Of a thread.
  parent_channel_id bigint,
  author_id bigint NOT NULL,
  content text NOT NULL,
  attachments integer NOT NULL,
  stickers integer NOT NULL,
  forwarded boolean NOT NULL,
  -- The time in the message id.
  posted_at timestamptz NOT NULL,
  edited_at timestamptz,
  deleted_at timestamptz,
  removed_by_rule text,
  PRIMARY KEY (guild_id, message_id)
);

CREATE INDEX message_log_message_posted_idx ON empirebot.message_log_message (posted_at);
-- With the message id, so that a page of a member's export is read in order.
CREATE INDEX message_log_message_author_idx ON empirebot.message_log_message (guild_id, author_id, message_id);
CREATE INDEX message_log_message_channel_idx ON empirebot.message_log_message (guild_id, channel_id, message_id);
CREATE INDEX message_log_message_parent_idx ON empirebot.message_log_message (guild_id, parent_channel_id)
  WHERE parent_channel_id IS NOT NULL;
-- What the list of edited and deleted messages reads, newest first.
CREATE INDEX message_log_message_changed_idx ON empirebot.message_log_message (guild_id, message_id DESC)
  WHERE edited_at IS NOT NULL OR deleted_at IS NOT NULL;

-- The texts a message had before. The first and the latest ones are kept.
CREATE TABLE empirebot.message_log_version (
  guild_id bigint NOT NULL,
  message_id bigint NOT NULL,
  ordinal integer NOT NULL,
  content text NOT NULL,
  replaced_at timestamptz NOT NULL,
  PRIMARY KEY (guild_id, message_id, ordinal),
  FOREIGN KEY (guild_id, message_id) REFERENCES empirebot.message_log_message ON DELETE CASCADE
);

CREATE TABLE empirebot.automod_state (
  guild_id bigint PRIMARY KEY REFERENCES empirebot.guild (id),
  -- Who saved the ban action, and when.
  ban_saved_by bigint,
  ban_saved_at timestamptz,
  bans_stopped_at timestamptz
);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON empirebot.message_log_message, empirebot.message_log_version, empirebot.automod_state TO empirebot_bot;

-- A case made by a rule has no author.
ALTER TABLE empirebot.moderation_case
  ADD COLUMN rule text,
  ADD CONSTRAINT moderation_case_rule_check CHECK (rule IS NULL OR author_id IS NULL);

-- The limits of automatic punishments count these.
CREATE INDEX moderation_case_rule_idx ON empirebot.moderation_case (guild_id, created_at) WHERE rule IS NOT NULL;

-- Written by migrate from MESSAGE_LOG_RETENTION_DAYS.
ALTER TABLE empirebot.retention_setting
  ADD COLUMN message_log_retention_days integer NOT NULL DEFAULT 7
    CHECK (message_log_retention_days BETWEEN 1 AND 30);
