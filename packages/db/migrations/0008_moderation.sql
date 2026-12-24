-- Moderation: numbered cases and their counter, and how long a case is kept.
-- Contracts: docs/contracts/moderation.md, "Tables". web gets no right.

CREATE TABLE empirebot.moderation_counter (
  guild_id bigint PRIMARY KEY REFERENCES empirebot.guild (id),
  last_number integer NOT NULL
);

CREATE TABLE empirebot.moderation_case (
  guild_id bigint NOT NULL REFERENCES empirebot.guild (id),
  number integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ban', 'kick', 'mute', 'warn')),
  -- No reference to member: a case stays after the member leaves.
  target_id bigint NOT NULL,
  -- Null once erased.
  author_id bigint,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 512),
  -- The id of the interaction that asked, never its token.
  request_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'applied', 'failed', 'unknown')),
  -- Null while the direct message has no outcome.
  message_sent boolean,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Of a mute.
  ends_at timestamptz,
  undo_by bigint,
  undo_reason text CHECK (char_length(undo_reason) BETWEEN 1 AND 512),
  closed_at timestamptz,
  closed_as text CHECK (closed_as IN ('expired', 'lifted', 'lifted_by_hand', 'voided', 'not_found')),
  -- The author erased their data while the case still counts for the limit: history hides them.
  author_erased boolean NOT NULL DEFAULT false,
  link_ends_at timestamptz,
  link_origin text CHECK (link_origin IN ('erase', 'leave')),
  PRIMARY KEY (guild_id, number),
  UNIQUE (guild_id, request_id),
  CHECK ((link_ends_at IS NULL) = (link_origin IS NULL))
);

-- At most one ban and one mute in force for a member.
CREATE UNIQUE INDEX moderation_case_open_idx ON empirebot.moderation_case (guild_id, target_id, kind)
  WHERE kind IN ('ban', 'mute') AND closed_at IS NULL AND state <> 'failed';
CREATE INDEX moderation_case_target_idx ON empirebot.moderation_case (guild_id, target_id, number);
CREATE INDEX moderation_case_author_idx ON empirebot.moderation_case (guild_id, author_id, created_at);
-- Recovery looks for the few cases still pending, every 5 minutes.
CREATE INDEX moderation_case_pending_idx ON empirebot.moderation_case (created_at) WHERE state = 'pending';

GRANT SELECT, INSERT, UPDATE, DELETE ON empirebot.moderation_counter, empirebot.moderation_case TO empirebot_bot;

-- Written by migrate from CASE_RETENTION_DAYS and CASE_LINK_DAYS.
ALTER TABLE empirebot.retention_setting
  ADD COLUMN case_retention_days integer NOT NULL DEFAULT 365 CHECK (case_retention_days BETWEEN 1 AND 3650),
  ADD COLUMN case_link_days integer NOT NULL DEFAULT 365 CHECK (case_link_days BETWEEN 1 AND 3650);
