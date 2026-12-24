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
in that order, so no module imports or names another. At most one installed module is `guard` and one `record`; a
second one, or a message handler in a module without `GuildMessages`, stops the boot.

## Path of a message event

The gateway reads the four message events as Discord sends them; the library keeps **no message cache**, so there are no
library partials and no second copy of any text.

Module switches are cached; while they are read, the events of the server wait and go on in the order they arrived. A
read that has not ended in 15 s failed: the waiting events are dropped and counted, the last known switch is not used and
the next event reads again. Until then neither module acts or records.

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

A guard or record handler is given text only when its own module declares `MessageContent` and the host turned it on. A
guard that fails removes nothing and the message is not consumed; it is still recorded, and the failure counted.

An action of the guard that removed messages returns the rule and their ids, and the action queue pushes a `removed`
record event. It and Discord's delete arrive in either order: the log applies both and never clears the rule.

### Edits, deletions and what is missing

| Event | Message log |
|---|---|
| Edit of a stored message | when it has an edit time and another text: the earlier text is kept as a version. At most 10 per message: the first and the latest 9 |
| Edit of a message not stored | **nothing**: only a new message is ever inserted, so no edit stores text posted while the log was off, the channel ignored, or before an erase |
| A field absent from an update | unknown, never taken as emptied |
| Delete | a stored message is marked deleted, with the rule when automod removed it. An event holds ids only: **who deleted is not known** |
| Bulk delete | each stored id as a delete; one notice with the count |
| Delete of a message not stored, or of a bot | nothing |

An edit and a delete carry no parent, category or author. They change stored rows only; a channel ignored since is applied
by reads and by the purge, not at this write. An edit from a channel the bot does not know is dropped and counted.

A forwarded message counts for flood. Its text is another person's: it is not stored, only that it was a forward.

### Threads, exempt roles and channels

- A thread follows its parent channel, and a channel its category, for every exempt or ignored list. When the bot does
  not know a thread's parent, it neither acts on nor stores the message.
- **Private threads are never recorded.** The bot asks no `Manage Threads`: automod covers a private thread only where
  the bot was added.
- **Automod never acts on**: the server owner; [staff](permissions.md#staff-roles), a suspended staff member
  excepted; an exempt role; a message in an exempt channel; a member whose roles the bot cannot resolve.
- The message log has no exempt role. It skips ignored channels and its own notice channel.

## Automod

| Rule | Levels (messages in seconds) | Actions | Action when first turned on |
|---|---|---|---|
| Flood: one member, all channels | off, strict 5 in 5, normal 8 in 10, relaxed 12 in 10 | delete; delete and mute | mute 10 minutes |
| Repeated: the same text by one member | off, 3 in 60, 5 in 60, 8 in 120 | delete; delete and mute | mute 10 minutes |
| Bait channel: any message there | off, or a chosen channel | delete and mute; delete and ban | mute 1 day |

Every rule starts off. A mute is 10 minutes, 1 hour, 1 day or 1 week. **Only text of 5 characters or more counts as
repeated; a message without text or a forward never does.** "Delete" removes the messages counted in the window (bulk
delete where two or more are in one channel), or the one in the bait channel. While the window of a member who triggered
lasts, further messages are deleted without a second punishment.

**A bait ban is always a [temporary ban](moderation.md#temporary-bans)**: 1 day, 3 days, 1 week (default), 2 weeks or
30 days, never permanent. It also asks Discord to delete the member's messages of the last day. What holds for temporary
bans holds for it, their release conditions included.

### The bait channel

The bait must be a text channel with no message in the last 24 hours (the id of its last message says it), and not the
system, rules, alert or notice channel, a parent of threads in use, or an exempt channel. The screen asks for
confirmation and recommends a notice in the channel. Except the quiet day, this is checked again at each trigger: a bait
that stopped qualifying does nothing, and staff are told.

### Automatic punishment

A punishment goes through the moderation service, as [a punishment by a rule](moderation.md#punishment-by-a-rule): only
while `moderation` is on (otherwise automod deletes and the settings screen says why), with its own limits, cases without
an author, and the origins `automod.flood`, `automod.repeated` and `automod.bait`
([permissions.md](permissions.md#system-origins)).

- **A late action is not taken:** an action not started within 60 s of its message is dropped and counted. A member
  whose case staff undid is not punished again for messages from before the undo.
- **Bans stop at the limit.** When automatic bans reach the limit, `automod` stops banning in that server and mutes
  instead (for 1 day), until someone who may choose the ban sets it again; the owner is told by direct message too.
- **Saving a ban action** needs `moderation.ban` as well and the recent two-factor, is a sensitive change in the change
  alerts, and records who saved it: every alert of that rule names that member.

**Alerts** go on the route of the [change alerts](jobs.md#change-alerts), ids and codes only, no mention, gathered into
one message per server every 10 seconds: each automatic punishment, the first refusal over a limit in an alert window,
the bans being stopped, a bait that stopped qualifying, and a missing permission, **once per rule and alert window**. At
most 20 lines per message, then a count. These messages neither count for the change alerts' volume nor close their
window. A deletion without punishment writes one `audit_event` per member, rule and window (actor `system`), and no
alert.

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
  never returns an older one; the daily purge removes it, [in committed batches](data.md#tables-of-messages), so at most
  one day later. No server setting raises it.
- **Recorded only** if posted after the log was turned on and while its channel was recorded. A channel that becomes
  ignored has its rows deleted by the next purge; `show` refuses them and `list` leaves them out at once.
- **Never stored:** direct messages, messages of bots and webhooks, system messages, private threads, ignored channels,
  attachment files, names or addresses (only how many attachments), and anything of a server with the module off.
- **Before the insert**, NUL characters and lone surrogates are replaced. A batch the database refuses is written again
  one by one; the message that fails is dropped and counted, so one bad text loses nobody else's. A batch lost with its
  connection is tried once more, and then dropped whole: a delete in it leaves its text unmarked until retention.

### Notice channel

Optional, a channel of the same server: checked when it is saved and again when it is posted to. At most one message
every 10 seconds per server, at most 20 lines, then a count; counts of bulk deletes, hidden changes and lost events
follow. When a notice cannot be posted there, or the bot no longer sees the channel, staff are told in the alert
channel, once until a notice arrives again.
A line has **no member id and no content**: channel, message id, edited or deleted; `show` names the author to who may
read it. Changes in channels that `@everyone` cannot view are only counted, as are bulk deletes and dropped events. The
screen warns when `@everyone` can view the notice channel. So content stays in the database, where the retention and an
erase reach it, and no member id is left in a channel.

### Reading

`/message-log show message` answers with one edited or deleted message: author id, channel, times, its versions (cut to
fit, escaped, `allowedMentions: { parse: [] }`, no link previews). `/message-log list [user] [channel] [page]` lists
edited and deleted ones, newest first, and **shows no text**. A message neither edited nor deleted is never shown.

The reader needs `message-log.read`, and must **hold now `ViewChannel` and `ReadMessageHistory` there, and `Connect` in a
voice or stage channel**, computed with role and member overwrites read from Discord, never from the mirror. A channel
hidden from the bot, or whose overwrites it cannot read, counts as gone; a channel that is gone is read only by the owner
or an `Administrator`. The rows, pages and totals of `list` hold only messages of channels the reader passes this check
for.

A thread is read as its channel, and counts as gone once Discord no longer answers for it. `list` asks about at most 50
threads, the newest first: past them a thread is left out for all but the owner and administrators. `show` answers the
same for a message that is not there and for one the reader may not read, and audits and counts both.

- Each read writes its `audit_event` in the transaction of the read, before the answer: the reader and the message or
  channel; a member filtered by is the row's target, never its detail; no content. A refusal for the channel is recorded
  as `denied`.
- At most **30 reads per reader in 10 minutes**, counted from those rows under one lock of the reader, so that
  parallel reads cannot pass it; past it the read is refused and staff are told:
  a stolen account must not copy the log.

## Never written anywhere else

Message content, its hash, attachment names and addresses are **never** in technical logs (the
[database's](runtime.md#database-logs) included), errors, `audit_event`, `change_notice`, cases, alerts, notices, job data
or metrics, and are never sent to a third party. Logs carry ids, codes and counts. A test fails when a marked text posted
in a test reaches any of these.

## Harmful content and members under age

Members include teenagers. Staff who find apparent sexual exploitation or grooming **report it to Discord and the
authorities and do not copy it**. This contract has **no legal hold**: retention and erase delete such content as any
other, and the maintainers decide on a hold before release.

**Members are told:** the host's privacy policy, which names the message log and its period, is linked from the replies
of `/bot data`. The settings screen asks for its address (`https`), and **the log records nothing until it is set**.

## What remains

A flood may fill a server's queue and so hide one message: it is counted, not recovered. A member may erase what they
wrote before staff read it. What was posted while the bot was away is never recorded. While the bot starts, a message
in a channel not yet known is dropped and counted, and a moved channel may show its old category, so an ignored or exempt
category can be missed. A delete dropped while its message was stored leaves it unmarked until its retention ends.

## Tables

Migrations of the `shared` series. `bot` reads and writes them. **No other role has any right on the two message
tables**: not `web`, not a reporting role, not a later API or owner tool (MCP). Each would need its own contract.
Their personal data, export, erase and purge: [data.md](data.md#tables-of-messages).

| Table | Fields |
|---|---|
| `message_log_message` | server, message id, channel, parent channel of a thread, author, content, counts of attachments and stickers, forwarded, posted, edited, deleted, rule that removed it |
| `message_log_version` | server, message id, order, content, when it was replaced; removed with its message |
| `automod_state` | server, who saved the ban action and when, when bans were stopped |
| `moderation_case` | new column `rule` ([moderation.md](moderation.md#tables)) |
| `retention_setting` | new column `message_log_retention_days`, 1 to 30, default 7 |

## Intents and permissions

| Intent | When |
|---|---|
| `GuildMessages` | always, once these modules are installed; not privileged |
| `MessageContent` | **privileged**: only when the host sets `MESSAGE_CONTENT_INTENT=true` (default `false`) and turns it on in the Developer Portal |

Without `MessageContent`, text arrives empty: **flood and the bait channel work, the repeated rule is off, and the message
log stores no text**, not even of the messages whose text would still arrive (those that mention the bot). Deletes still
reach the record stage and mark rows stored earlier, and the guard gets no content. Both settings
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

The bot asks no `ReadMessageHistory`, `ViewAuditLog` or `ManageGuild`. A channel hidden from the bot is not covered: the settings
screens list those the mirror holds as hidden.

## Settings

As [module settings](module.md#settings-and-switches): one service, a validated schema with a version, the revision the
screen read, the actor's audit row, and every key staff choose announced to staff. Screens use select menus, and one modal for the
policy address.

| Screen | Sets |
|---|---|
| `/automod settings` | per rule: level or channel, action, mute or ban time; exempt roles and exempt channels (25 each). Lists the roles exempt as staff. Shows what is missing: the moderation module, the intent, a permission, hidden channels |
| `/message-log settings` | privacy policy address, notice channel, ignored channels (25). Shows the retention and the intent |

`automod` declares its exempt roles in [`settings.powerRoles`](module.md#settings-and-switches): a role that members get
by themselves cannot be exempt, or anyone could turn automod off for themselves.

Settings hold channel and role ids and that address, never member ids. Choosing an action that mutes or bans also needs
the actor to hold `moderation.mute` or `moderation.ban`: nobody sets up a punishment they may not give. The bot reads
settings and switches from a cache at most 30 s old.

The message log's settings are version **1**: `privacyPolicyUrl` (the address; empty or absent means not set),
`noticeChannelId` (a channel id or null) and `ignoredChannelIds` (an array of channel ids). The writer and the purge read
these keys in the database as stored, with no upgrade: under any other version nothing is recorded and the list removes
nothing. A new version changes those reads in the same change.

`recordedSince` is the time, on the database's clock, at which a channel last **became** recorded: the address first
set, a channel no longer ignored, or the notice channel moved. Only the module's service sets it, and the writer stores
nothing posted before it, or before the log was switched on. Any other save leaves it, so that messages still queued are
kept.

The module can be switched on without the address or the intent: it records nothing until it has both, and the screen
says which is missing. An ignored channel that is hidden from the bot, or that the one who saves cannot
read, may be missing from their menu and stays ignored.

## Under a flood

| What | Bound |
|---|---|
| Counters of the rules | at most 30 entries per member, 20,000 members, and 4,000 of them for one server, so that a large one does not empty the others; the least recently seen is forgotten and starts from zero |
| Events waiting for switches | 5,000, at most 1,000 per server; they may hold text |
| New messages with the guard, and with the consumers | 5,000 of each, at most 1,000 per server, the two apart so that a slow consumer never keeps a message from the guard; they may hold text |
| Actions (delete, punish) | a queue of 500, at most 100 per server, apart from recording so that it never waits for it; those of one server run one at a time, so a slow one delays the ones behind it |
| Records | a queue of 5,000 events, at most 1,000 per server; one writer, in order of arrival, in batches of up to 100 or 1 s. Deletes have 1,000 places more, at most 200 per server. The writer waits 5 s on a lock and 10 s on a statement |
| A full queue | the new work is dropped and **counted** per server and kind: a log line each minute, and a line in the notice channel |
| Delete requests | at most 20 a second for the bot, a fifth of them for one server (a bulk delete is one) |
| Refused delete (403) | that channel is not tried again for 10 minutes |
| 429 | the library waits; no retry loop of our own |

Queues live in memory: a restart or a disconnect loses what they held, and messages sent meanwhile are not fetched
afterwards. A delete of a message that was dropped finds nothing.

## Later consumers

Each has its own contract; this one fixes where it runs and what it may never do. Custom commands and replies also need
the text, an order among consumers and a way to say a message was answered: their contract adds these.

| Consumer | Reads | Rule fixed here |
|---|---|---|
| XP (F-037) | ids, channel, time, roles; **no content** | not for a message the guard removed, a bot, a webhook or a blocked member |
| Custom commands (F-064) | content, in memory | before automatic replies; never answers a bot; no mention from stored text |
| Automatic replies (F-065) | content, in memory | only when no custom command answered: at most one answer per message |

## Changes this makes elsewhere

Written into the contracts that own them:

| Where | What is there |
|---|---|
| [moderation.md](moderation.md#punishment-by-a-rule) | punishment by a rule, its limits, the case with a rule and no author, its audit log reason |
| [permissions.md](permissions.md#system-origins) | the origins of `automod`, and who is [staff](permissions.md#staff-roles) |
| [module.md](module.md#message-events) | message handlers and their stages, an intent that depends on a host key, origins checked at boot |
| [data.md](data.md#tables-of-messages) | the tables, export, erase, purge, restore and backups |
| [runtime.md](runtime.md#configuration) | the three keys, the check of the tombstone period, [database logs](runtime.md#database-logs), grants |
| [jobs.md](jobs.md#change-alerts) | what else is posted on the route of the change alerts |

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
