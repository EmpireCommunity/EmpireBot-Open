# @empirecommunity/bot-modules

Shared feature modules.

- `moderation`: `/moderation` with ban, unban, kick, mute, unmute, warn, unwarn and history. Each command reads its
  options and asks the service of `bot-domain`; nothing here calls Discord or the database. Its data hooks cover the
  cases. Rules: the
  [moderation contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/moderation.md).
- `sample`: one public command with a button, which shows a manifest, its bot part, the check of who clicked and, in a
  table of its own that counts the uses of the command, the `data` hooks of member data. The shipped `bot` installs its
  data alone (`sampleDataManifest`), so that what is in that table is still exported, erased and purged.

The texts of each are in the namespace of its name in `bot-i18n`.

Part of [EmpireBot-Open](https://github.com/EmpireCommunity/EmpireBot-Open), licensed GPL-3.0-only. What this package may depend on is set in the
[packages contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/packages.md).
