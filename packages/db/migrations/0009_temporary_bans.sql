-- Temporary bans and suspensions that suspend nothing.
-- Contracts: docs/contracts/moderation.md, "Temporary bans", "Limit and suspension" and "Tables".
-- An older bot on this schema never lifts a temporary ban until it is upgraded again.

-- Every ban that exists stays permanent: no ends_at is filled in.
ALTER TABLE empirebot.moderation_case
  -- When staff were told that the ban was not lifted, or that the ban in force is not the case's.
  ADD COLUMN expiry_alerted_at timestamptz,
  DROP CONSTRAINT moderation_case_closed_as_check,
  ADD CONSTRAINT moderation_case_closed_as_check
    CHECK (closed_as IN ('expired', 'lifted', 'lifted_by_hand', 'replaced', 'voided', 'not_found'));

-- The temporary bans the expiry looks for, every 5 minutes.
CREATE INDEX moderation_case_due_idx ON empirebot.moderation_case (ends_at)
  WHERE kind = 'ban' AND closed_at IS NULL AND state <> 'failed' AND ends_at IS NOT NULL;

-- True by default, so that a row written by an older bot still suspends.
ALTER TABLE empirebot.staff_suspension ADD COLUMN suspends boolean NOT NULL DEFAULT true;

-- The owner's rows were written for the alert only. One of somebody who is owner no longer cannot be told apart: the
-- new owner lifts it. A real suspension of who owns the server now is marked too, and ends: it stays lifted even if
-- ownership moves back.
UPDATE empirebot.staff_suspension s SET suspends = false
  FROM empirebot.guild g WHERE g.id = s.guild_id AND s.user_id = g.owner_id;
