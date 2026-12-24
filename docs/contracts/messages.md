# Contract: message pipeline

Status: **proposed**. Risk: High (personal data, content of messages, automatic punishment, bot output). Decisions: OD-17
(messages are read in every channel, content stored only where a module needs it), OD-24 (message log: 30 days in the
maintainers' bot, 7 by default here), OD-43 (limit of automatic bans and kicks), OD-61 (minimal scope; this comes
after). Discord facts checked 2026-12-24.

It fixes one path for a message event, and builds its first two users: **automod** (bait channel, flood, repeated
messages) and the **message log**. Everything else follows [module.md](module.md), [permissions.md](permissions.md),
[data.md](data.md), [jobs.md](jobs.md), [runtime.md](runtime.md) and [moderation.md](moderation.md).

## First slice

| In | Waits, and why |
|---|---|
| Bait channel (F-015), flood and repeated messages (F-012): delete, mute, and ban from the bait channel | Content filter (F-014) and mass mentions in one message: [Discord's AutoMod](#what-discords-automod-does-instead) does them, before the message is posted |
| Message log of edited and deleted messages (F-017) | Anti-raid (F-013): joins, not messages; its own contract |
| Settings by Discord commands, automatic punishment as numbered cases, its limit and alert | Warn, kick and escalation by warnings (F-004) |
| | XP, custom commands, automatic replies: a place in the order, [their own contracts](#later-consumers) |
| | Member, voice and server logs (F-018, F-019); who deleted a message; copies of attachments |

Embeds and announcements (F-060, F-061) are messages the bot sends on a command, not message events: not covered here.

## Modules

| Module | Commands | Capabilities (all sensitive) |
|---|---|---|
| `automod` | `/automod settings` | `automod.configure` |
| `message-log` | `/message-log settings`, `/message-log show`, `/message-log list` | `message-log.configure`, `message-log.read` |

Both are off until turned on (`/bot modules`). Commands answer ephemerally, after a deferred response. A module's bot
part may declare a message handler with its **stage**: `guard` (may remove the message), `record` or `consume`. Stages run
in that order, so no module imports or names another.

## Path of a message event

The gateway reads the four message events as Discord sends them; the library keeps **no message cache**, so there are no
library partials and no second copy of any text.

**Dropped at intake**, before anything reads the content: no server; a server not allowed, or with neither module on; a
type other than default or reply (system messages); a message of a bot or a webhook, **the bot's own included**. Those
are never punished, recorded or answered.

A new message then goes through, in order:

| Stage | What runs | May read | May keep |
|---|---|---|---|
| guard | bait channel, then flood, then repeated; **the first that acts ends the stage** | ids, channel, time, the author's roles; for repeated, the content | in memory only: ids, times and a keyed hash of the content, for the rule's window |
| record | message log, **also when the guard acted** | ids, channel, time, content, counts of attachments and stickers | [the two tables](#tables) |
| consume | later modules, **only when the guard did not act** | what their contract declares | what their contract declares |

Each handler gets a view holding only what its row names. The hash uses a random key made at each start and is never
stored or logged. Our rules look at new messages only; an edit goes to the record stage.

### Edits, deletions and what is missing

| Event | Message log |
|---|---|
| Edit of a stored message | when it has an edit time and another text: the earlier text is kept as a version. At most 10 per message: the first and the latest 9 |
| Edit of a message not stored, younger than the retention | stored as it is now, marked "earlier text unknown" |
| A field absent from an update | unknown, never taken as emptied |
| Delete | a stored message is marked deleted, with the rule when automod removed it. An event holds ids only: **who deleted is not known** |
| Bulk delete | each stored id as a delete; one notice with the count |
| Delete or edit of a message never stored and too old, of a bot, or from before the module was on | nothing |

A forwarded message counts for flood. Its text is another person's: it is not stored, only that it was a forward.

### Threads, exempt roles and channels

- A thread follows its parent channel, and a channel its category, for every exempt or ignored list. When the bot does
  not know a thread's parent, it neither acts on nor stores the message.
- **Private threads are never recorded.** The bot asks no `Manage Threads`: automod covers a private thread only where
  the bot was added.
- **Automod never acts on**: the server owner; a member whose roles carry a
  [dangerous permission](permissions.md#role-contents) or a grant of a sensitive capability (staff are exempt); an
  exempt role; a message in an exempt channel; a member whose roles the bot cannot resolve.
- The message log has no exempt role. It skips ignored channels and its own notice channel.

## Automod

| Rule | Levels (messages in seconds) | Actions | Action when first turned on |
|---|---|---|---|
| Flood: one member, all channels | off, strict 5 in 5, normal 8 in 10, relaxed 12 in 10 | delete; delete and mute | mute 10 minutes |
| Repeated: the same text by one member | off, 3 in 60, 5 in 60, 8 in 120 | delete; delete and mute | mute 10 minutes |
| Bait channel: any message there | off, or a chosen channel | delete and mute; delete and ban | mute 1 day |

Every rule starts off. A mute is 10 minutes, 1 hour, 1 day or 1 week. "Delete" removes the messages counted in the
window (bulk delete where two or more are in one channel), or the one in the bait channel. A ban also asks Discord to
delete the member's messages of the last day. While the window of a member who triggered lasts, further messages are
deleted without a second punishment.

### Automatic punishment

It goes through the [moderation service](moderation.md#order-of-a-punishment), never around it, and only while the
`moderation` module is on; otherwise automod deletes and the settings screen says why. What differs from a staff
punishment:

| Point | Rule |
|---|---|
| Actor | `{ kind: 'system', origin: 'automod.flood' }` (or `.repeated`, `.bait`), with `moderation.mute` or `moderation.ban` and the member as target in `authorize`, so never the owner or the bot; a mirror that is not fresh refuses |
| Case | no author; a new column `rule` holds the origin, and history shows "by automod". The reason is a fixed text per rule in the server's language: **never any message content** |
| Repeat | the interaction id is `automod:<message id>`: an event delivered again answers with the same case. An open mute or ban of the member refuses a second one |
| Limit | at most `AUTOMOD_LIMIT` (default 10) automatic punishments per server in `PUNISHMENT_WINDOW_MINUTES`, counted under the case counter's lock, apart from the limits of staff. Past it the messages are still deleted and **nobody is punished**. Nothing is suspended |
| Undo | `/moderation unmute` and `unban`, as for any case |
| Member | the same direct message as a staff punishment |

**Alert:** each automatic punishment, the first refusal over the limit in a window, and a missing permission go to staff
on the route of the [change alerts](jobs.md#change-alerts), ids and codes only, no mention, gathered into one message per
server every 10 seconds. A deletion without punishment writes one `audit_event` per trigger (actor `system`, the rule,
the member, how many messages) and no alert.

### What Discord's AutoMod does instead

Staff set it up in Discord's server settings. It can block a message **before** it is posted, checks edits too, and
needs no content to reach the bot.

| Need | Discord AutoMod |
|---|---|
| Forbidden words and phrases | keyword rules (at most 6, each with 1000 keywords and 10 patterns) |
| Invites, links with allowed ones, e-mail addresses (F-014) | a keyword rule with patterns, its allow list and exempt channels |
| Watch a link without blocking | a keyword rule whose only action is the alert |
| Swearing, sexual content, slurs | the preset rule |
| Many mentions in one message, mention raids | the mention spam rule (at most 50) |
| Generic spam | the spam rule |

The bot does not create, read or change these rules (that needs `Manage Server`, which it does not ask), makes no case
for what they do, and never sees a message they blocked.

## Message log

**Purpose:** let staff see what a removed or edited message said. To do that the bot has to keep the text of **every**
message of a recorded channel for the retention period: Discord does not send it again when it is deleted.

- **Retention:** counted from when the message was posted, not from its edit or deletion. `MESSAGE_LOG_RETENTION_DAYS`,
  host configuration, 1 to 30, default 7, written by `migrate` to `retention_setting` like the case periods. A read
  never returns an older one; the daily purge removes it, so at most one day later. No server setting raises it.
- **Never stored:** direct messages, messages of bots and webhooks, system messages, private threads, ignored channels,
  attachment files, names or addresses (only how many attachments), and anything of a server with the module off.
- **Content never leaves the database except to a reader.** The notice channel, when one is chosen, gets one message
  at most every 10 seconds per server with lines of: member id, channel, edited or deleted, message id, and counts for
  bulk deletes and dropped events. **No content.** So an erase and the retention reach every copy of the text the bot made.

### Reading

`/message-log show message` answers with one edited or deleted message: author id, channel, times, its versions (cut to
fit, escaped, `allowedMentions: { parse: [] }`, no link previews). `/message-log list [user] [channel] [page]` lists
edited and deleted ones, newest first. A message that was neither is not shown.

The reader needs `message-log.read` **and must be able to view the channel now**, by Discord's own computation (role and
member overwrites); for a channel that is gone, only the owner or an `Administrator`. Every read writes an
`audit_event` with the reader and the message or channel; a member filtered by is the row's target, never its detail.
It never holds content.

## Never written anywhere else

Message content, its hash, attachment names and addresses are **never** in technical logs, errors, `audit_event`,
`change_notice`, cases, alerts, notices, job data or metrics, and are never sent to a third party. Logs carry ids, codes
and counts. A test fails when a marked text posted in a test reaches any of these.

## Tables

Migrations of the `shared` series. `bot` reads and writes them; `web` gets no right.

| Table | Fields |
|---|---|
| `message_log_message` | server, message id, channel, parent channel of a thread, author, content, counts of attachments and stickers, forwarded, earlier text unknown, posted, edited, deleted, rule that removed it |
| `message_log_version` | server, message id, order, content, when it was replaced; removed with its message |
| `moderation_case` | new column `rule`; a case has a rule or an author, never both |
| `retention_setting` | new column `message_log_retention_days`, 1 to 30, default 7 |

| Data | On erase | Retention |
|---|---|---|
| Author and content, both tables | **deleted** | the retention above |
| Automatic case: member, reason | as [every case](moderation.md#tables) | as every case |

- **Erase** removes every stored message of the member in that server and drops those still queued. A message posted
  before a deletion the member asked for is never inserted afterwards: the insert checks the tombstone. What they post
  after it is recorded again, while they are in a server with the log on.
- **Export** (`/bot data export`): the member's own stored messages, with channel, times and versions. Nobody else's.
- **A member who left or was banned:** kept to the retention, so staff can still read what was removed. The daily purge
  also removes messages of members gone longer than the member grace.
- **A removed server** loses both tables with the rest of its data. Turning the module off stops new rows; old ones
  expire.
- **Backups:** the two tables hold the most sensitive text of the database and little is lost without them. Backups leave
  their data out (`pg_dump --exclude-table-data`), as the backup instructions say; a host who keeps them counts its
  backup retention into what its privacy policy states.
- A host publishes a privacy policy that names the message log and its period **before** turning it on.

## Intents and permissions

| Intent | When |
|---|---|
| `GuildMessages` | always, once these modules are installed; not privileged |
| `MessageContent` | **privileged**: only when the host sets `MESSAGE_CONTENT_INTENT=true` (default `false`) and turns it on in the Developer Portal |

Without `MessageContent`, text arrives empty: **flood and the bait channel work, the repeated rule is off, and the message
log records nothing**, not even the messages whose text would still arrive (those that mention the bot). Both settings
screens say so. With the key `true` and the portal off, the gateway refuses the connection and the bot stops with a
configuration error. With more than 10,000 users, Discord reviews the use of the intent.

The intent is for the whole process: content of every visible channel arrives for every server, and is dropped at intake
where neither module is on.

| Bot permission | For |
|---|---|
| `ViewChannel` | to see the channel |
| `ManageMessages` | to delete |
| `SendMessages` | the notice channel |
| `ModerateMembers`, `BanMembers` | the punishments, as in moderation |

No `ReadMessageHistory`, `ViewAuditLog` or `ManageGuild`. A channel hidden from the bot is not covered: the settings
screens list those the mirror holds as hidden.

## Settings

As [module settings](module.md#settings-and-switches): one service, a validated schema with a version, the revision the
screen read, the actor's audit row, and every key announced to staff. Screens use select menus only.

| Screen | Sets |
|---|---|
| `/automod settings` | per rule: level or channel, action, mute time; exempt roles and exempt channels (25 each). Shows what is missing: the moderation module, the intent, a permission, hidden channels |
| `/message-log settings` | notice channel, ignored channels (25). Shows the retention and the intent |

Settings hold channel and role ids, never member ids. Choosing an action that mutes or bans also needs the actor to hold
`moderation.mute` or `moderation.ban`: nobody sets up a punishment they may not give. The bot reads settings and switches
from a cache at most 30 s old.

## Under a flood

| What | Bound |
|---|---|
| Counters of the rules | at most 30 entries per member and 20,000 members; the least recently seen is forgotten and starts from zero |
| Actions (delete, punish) | a queue of 500, at most 100 per server, apart from recording so that it never waits for it |
| Records | a queue of 5,000 events, at most 1,000 per server; one writer, in order of arrival, in batches of up to 100 or 1 s |
| A full queue | the new work is dropped and **counted** per server and kind: a log line each minute, and a line in the notice channel |
| Refused delete (403) | that channel is not tried again for 10 minutes |
| 429 | the library waits; no retry loop of our own |

Queues live in memory: a restart or a disconnect loses what they held, and messages sent meanwhile are not fetched
afterwards. A delete of a message that was dropped finds nothing.

## Later consumers

Each has its own contract; this one fixes where it runs and what it may never do.

| Consumer | Reads | Rule fixed here |
|---|---|---|
| XP (F-037) | ids, channel, time, roles; **no content** | not for a message the guard removed, a bot, a webhook or a blocked member |
| Custom commands (F-064) | content, in memory | before automatic replies; never answers a bot; no mention from stored text |
| Automatic replies (F-065) | content, in memory | only when no custom command answered: at most one answer per message |

## Changes this makes elsewhere

| Where | Change |
|---|---|
| [moderation.md](moderation.md) | punishment by a `system` actor; column `rule`; automatic punishment leaves its "Out" list; recovery names the rule as actor; the staff limits do not count these cases |
| [module.md](module.md) | a bot part may handle message events, with a stage; an intent may depend on a host key; `message-log` and `automod` events only where they are on |
| [data.md](data.md) | the two tables, their export, erase and purge |
| [runtime.md](runtime.md) | `MESSAGE_CONTENT_INTENT`, `MESSAGE_LOG_RETENTION_DAYS`, `AUTOMOD_LIMIT`; grants; one column in `retention_setting` |
| [permissions.md](permissions.md) | no change: `system` actors already exist |

## Discord facts used

| Fact | Page under docs.discord.com/developers |
|---|---|
| `GUILD_MESSAGES`: message create, update, delete and bulk delete | `events/gateway#list-of-intents` |
| `MESSAGE_CONTENT` is privileged; without it `content`, `embeds`, `attachments`, `components` and `poll` are empty, except in the app's own messages, DMs, messages that mention it and message commands | `events/gateway#message-content-intent`, `resources/message#message-object` |
| Privileged intents are turned on in the portal; close code 4014 without; review past 10,000 users | `events/gateway#privileged-intents` |
| An update carries the message object; a delete carries ids only, a bulk delete the list of ids | `events/gateway-events#message-update`, `#message-delete`, `#message-delete-bulk` |
| `webhook_id` marks a webhook's message; types 0 default and 19 reply; a forward carries a snapshot | `resources/message#message-object`, `#message-object-message-types`, `#message-reference-object` |
| Deleting another's message needs `MANAGE_MESSAGES`; bulk delete takes 2 to 100 ids, none older than 2 weeks | `resources/message#delete-message`, `#bulk-delete-messages` |
| Threads take the parent's permissions; private threads need an invite or `MANAGE_THREADS` | `topics/threads`, `topics/permissions#inherited-permissions-threads` |
| Channels the bot cannot view arrive marked `CHANNEL_OBFUSCATED` | `resources/channel#channel-object-obfuscated-channels` |
| AutoMod trigger types, limits, actions; managing needs `MANAGE_GUILD` | `resources/auto-moderation` |
| 50 requests per second for a bot | `topics/rate-limits#global-rate-limit` |

Not stated on those pages, to confirm on a test server: whether the messages a ban deletes are announced as delete
events, whether any message event arrives for a channel the bot cannot view, and whether an update always carries the
full text.
