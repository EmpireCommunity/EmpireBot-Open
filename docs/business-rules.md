# Business rules

Generic rules that every module follows. Feature ids refer to [features.md](features.md). Status: planned; values marked
"default" are starting points that a server owner can change unless a rule says otherwise.

## 1. Servers and modules

- The bot serves many servers at once; each has its own settings, data and language. Data of one server is never visible to
  or used by another.
- Every feature is a module. A server enables or disables each module on its own; a disabled module does nothing, answers
  no commands and keeps its data until the owner deletes it.
- Modules that need extra setup (social alerts, AI chat) stay off until configured.
- The setup assistant (F-119) lists what is enabled and what is misconfigured.

## 2. Permissions

- A command can be allowed or denied per role and per channel (F-117). Server administrators can always run setup commands.
- The default is safe: moderation commands are denied to everyone except roles the owner picks.
- The bot never acts above its own role in the hierarchy, and never on the server owner or on members with a higher role than
  the staff member who asked. It explains why it refused.
- Commands have a cooldown (default per command); staff can change it.
- A member blocked from the bot (F-009) gets no replies from the bot and earns no XP or coins.
- The staff web panel is reachable only by members who hold a role the owner chose as panel manager; the panel checks that
  with Discord on login and again on every change.

## 3. Moderation and punishments

- Every punishment needs a reason (F-006). The punished member gets a DM with the reason unless DMs are closed; failing to
  send the DM never blocks the punishment.
- Each punishment is a numbered case (F-016) with author, target, reason, type, time and expiry. Cases cannot be edited by
  chat commands, only annotated; deleting a case is a staff-manager action and is itself logged.
- Temporary punishments (ban, mute, role) expire by themselves, even after a bot restart.
- Warnings (F-004) count toward thresholds the server defines, for example "3 warnings in 30 days = 1 day mute". The
  automatic punishment is recorded as a case by the bot.
- Bulk actions (F-002, F-007) ask for confirmation, show how many members or messages will be hit, and are logged as one case
  group.
- Votekick (F-008) works only when enabled, only in channels the owner picked, needs a minimum number of votes from members
  with a minimum time on the server, and never targets staff.
- Anti-nuke limit per staff member: by default 10 bans or kicks by one person in 10 minutes (configurable). Past it, that
  person's sensitive capabilities are suspended and the server owner is alerted.
- A ban appeal (F-011) is one open appeal per banned person; staff decide, the person is told the result. An appeal does not
  unban by itself.

## 4. Automod and protection

- Each automod rule (F-012 to F-015) has an action chosen by the owner: delete, warn, mute, kick or ban, and can exempt roles
  and channels. Staff are exempt by default.
- Automod actions are recorded as cases so staff can review and undo them.
- Anti-raid (F-013) triggers on thresholds (joins per time window, account age, suspicious names). When it triggers it
  tells staff and applies the configured action; it does not act on members who joined before the window.
- The honeypot channel (F-015) is hidden from normal use; the configured action is applied at once, and the message is deleted.
- Content filters match on what the owner configured; they never send message content to third parties.

## 5. Logs

- Logs (F-016 to F-019) go to channels the owner picks; each type can be turned off.
- Message content is stored only where a module needs it: the message log (default 7 days, configurable, then deleted),
  evidence attached to a case, suggestions and quotes (section 12).
- Logs shown in channels follow the channel's visibility: the owner is responsible for making log channels staff-only.

## 6. Joining, verification and roles

- Verification (F-029) gives the member role on button press; a failed or ignored verification can kick after a timeout if
  the owner configures it.
- Self-assignable roles (F-033) can only hand out roles below the bot's own role and never roles with moderation
  permissions.
- Temporary roles (F-034) are removed on expiry even after a restart.
- Level roles (F-038) are granted and removed by the bot only; it records why.

## 7. Levels and XP

- XP comes from messages (with a cooldown so spam does not pay) and from time in voice channels (not while alone, muted or
  deafened, if the owner chooses so). Blocked members, roles and channels earn nothing.
- Level thresholds follow one documented formula; multipliers per role stack in a documented way.
- Staff can adjust XP; every adjustment is logged with who and why.
- XP has no cash value and cannot be exchanged for money.
- Giving or betting XP (F-041) follows the same safety rules as coin transfers (section 8).

## 8. Virtual coin and economy

- The virtual coin is **never sold for money, never tied to payments or contributions**, and has no cash value. No feature may
  convert real money into coins or coins into money.
- Gambling-style games (F-049, F-051) use only the virtual coin. They have a daily bet limit, a cooldown, a house edge that is shown
  to the player, and never pay out anything with real value. Members must be told the odds.
- Balances are integers. All coin changes happen in one database transaction that also writes a ledger entry (who, what,
  why, before, after). Balances never go below zero and a transfer cannot be applied twice.
- Transfers (F-046) have limits and a cooldown; transfers to oneself and to bots are refused. Staff grants and removals are logged.
- Idle balance fee (F-052) applies only above a threshold the owner sets, with a vacation mode that pauses it; it never takes a
  balance below zero.
- Stealing coins from other members is not a feature.
- Home broker (F-053) uses fictional holdings; no real trading, no financial advice.
- Shop items and roles (F-048) are defined by the server owner; the bot refuses purchases the member cannot afford.

## 9. Giveaways, events and polls

- A giveaway picks winners at random among valid entries when it ends; rerolls are logged. Entry requirements (role, level,
  server time) are checked when entering and again when drawing.
- Polls and suggestions count one vote per member (or several, if the creator allows multiple choice); staff decisions on suggestions are
  public in the channel.

## 10. Messages, custom commands and automations

- Content staff create (embeds, announcements, custom commands, automations, automatic replies) is external input: it may
  not trigger mass mentions (`@everyone`, `@here`, role mentions) unless the author has permission to do so themselves.
- Custom commands and automations run with the bot's limited rights, never with more than their author has, and cannot
  call other commands recursively without a depth limit.
- Links and mentions posted by automatic features respect the allowed-mentions settings of Discord.

## 11. Social networks and AI

- Social alerts (F-073 to F-077) only post links and short summaries from the source, to channels the owner picks; members who
  register their own channel (F-075) can remove it at any time.
- AI chat (F-115) is optional and off by default. The host supplies the provider key. The owner decides the channels where
  it works. Message text sent to the provider is only what is needed to answer. The bot says clearly that the member is
  talking to an AI and that the text leaves the server to the provider.

## 12. Data protection and member rights

- Stored personal data is limited to: Discord ids, per-server settings and history needed by modules (cases and their
  evidence, warnings, XP, coins, profile fields, birthdays, reminders, suggestions, quotes), optional registered social
  channels, and the short-lived message log. Staff display names are stored only for panel users
  ([data contract](contracts/data.md)).
- Birthdays, profile text, gender for sentences and registered channels are given by the member and can be changed or
  removed by the member at any time.
- Retention: engagement and coin data, suggestions and quotes included, are kept while the person is a member and deleted
  with them or on request. Case evidence follows its case and is removed on deletion, unless a punishment is
  still active. Proposed: a quote is also removed when the original message is deleted.
- **My data (F-123):** a member can see everything stored about them on a server, export it in a machine-readable file, and
  delete it. Deletion removes or anonymizes profile data, XP, coins, reminders, birthdays, suggestions, quotes and
  registered channels. Ledger entries
  keep their numbers and lose the link to the person. Records that protect the community stay: the moderation case history
  keeps its link to the person for 1 year after deletion or leaving (default; legitimate interest, which the host states
  in its privacy policy), or until an active punishment ends (never beyond the normal retention of the case), and a bot block stays while it is
  active. Backups are kept for a period each host configures and states in its privacy policy.
- When a member leaves a server, the data of that server is kept for a grace period (default 30 days, configurable) in
  case they return, then deleted, except the case history and an active block. When the bot is removed from a server, all data of that server is deleted after the same period.
- Logs contain ids and event types only, never message content or names.
- Retention of each personal field is written next to its table in the database schema docs when they exist.

## 13. Languages

- Supported: Brazilian Portuguese (pt-BR) and English (en). Each server has a default language; each member can choose
  their own, which applies to replies sent to them.
- Text that goes to a shared channel uses the server language.
- The member can pick a gender (F-124) so the bot can inflect sentences in pt-BR; the default is neutral wording.
- Every message exists in both languages with the same key; a missing key falls back to English and is reported as a bug.
