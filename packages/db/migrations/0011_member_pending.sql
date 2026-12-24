-- Whether a member is still on the rules screening, to see it end, also across a restart. Empty means unknown, which
-- counts as still on it. Contract: docs/contracts/joining-roles.md, "Stored data".
ALTER TABLE empirebot.member ADD COLUMN pending boolean;
