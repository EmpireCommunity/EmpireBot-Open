# Contract: data v1 and "my data" (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code. Risk: High (personal data,
deletion). Decisions: OD-7, OD-23 with D22 (deletion covers backups) and D42 (retention), OD-24 (retention values), OD-35
(two-factor record), OD-36 (change records), OD-37 (case history after erase or leaving), OD-43 (case retention
and evidence), OD-44 (backup retention), F-123.
Access by role: [runtime.md](runtime.md).

Sections changed for the module system are **proposed** until the maintainers approve them ([README](README.md)).

## Rules for every table

- Carries `guild_id` when the data belongs to a server, and **every query filters by it**. One server's data is never
  visible to another.
- Discord ids are `bigint` in the database and strings in TypeScript.
- Store only what a feature needs. No message content, e-mail or IP address in any F0 table; no member names except
  those listed below.
- A table that refers to a person declares it in a module data declaration (purpose, retention, deletion). A CI test
  reads the schema and fails on an undeclared user column.

## Tables of F0

| Table | Main fields | Personal data: purpose, retention, on erase |
|---|---|---|
| `guild` | id, name, owner id, joined, left, purge after | owner id: authorization; deleted with the server |
| `guild_module`, `guild_setting` | module, enabled, JSON with schema version and `revision` (server language under `core`), updated by | updated by: accountability; anonymize |
| `guild_role`, `guild_channel`, `guild_sync` | names, positions, permissions, role overwrites of channels (member overwrites are not mirrored), flags, sync state, heartbeat, last time fresh | none. Channels flagged as obfuscated are kept as hidden, never by name |
| `member`, `member_role` | user, locale, gender, joined, left, roles | authorization, language; 30 days after leaving (host configuration); delete |
| `staff_profile` | user, display name (only holders of a panel capability) | panel readability; removed with the capability; delete |
| `staff_verification` | user, verified at (one row per person, not per server) | authorization of sensitive actions; deleted 30 days after verification; delete |
| `member_block` | user, reason, author, expiry | protects the server; while active; kept on erase and after leaving while active |
| `permission_grant`, `command_rule` | role or channel, command or capability, effect (optional in a command rule that only overrides the cooldown), cooldown override | none |
| `permission_revision` | server, revision of its grants and command rules | none |
| `retention_setting` | grace days of the installation | none |
| `audit_event` | producer (database role), actor, action, target, outcome, reason, time | accountability; 1 year; pseudonymize on erase |
| `change_notice` | table, key, server, database role, time | alerts; deleted once posted; expiry: [jobs.md](jobs.md#change-alerts) |
| `guild_alert_channel` | server, channel | none |
| `action_request` | created with the first action type, not in F0 ([jobs.md](jobs.md#action_request)) | execute and report; 7 days after the end |
| `panel_session` | hashes, user, times, two-factor flag | login; 7 days after expiry; delete |
| `outbox_event`, jobs | ids and event data (jobs: [ids only](jobs.md#pg-boss-queues)) | delivery; 7 days after completion |
| `privacy_request` | user, server, kind, status (`awaiting_confirmation`, `pending`, `done`, `expired`), times | proof of handling; 1 year; kept |
| `deletion_tombstone` | server, user, scope, time | reapply deletions after a restore; longer than the oldest restorable backup (host configuration, default 45 days) |

Technical logs hold no personal data and are rotated; whether by age or by size is host configuration. Module tables
arrive with their modules (cases and message log: their own contracts; message log default 7 days, configurable).

## Tables of moderation

Rules and fields: [moderation.md](moderation.md#tables).

| Table | Main fields | Personal data: purpose, retention, on erase |
|---|---|---|
| `moderation_case` | server, number, kind, member, author, reason, state, times (the end of a temporary ban included), who asked to undo and why, end of the link | member and reason: the history of punishments; 1 year after closing; kept. Author: staff accountability and the limits; removed from the case. Who asked to undo and the reason they wrote: removed |
| `moderation_counter` | server, last number | none |
| `staff_suspension` (core) | server, user, when, whether it suspends, when lifted and by whom, when announced | stops a misused account; while it stands, 1 day after a lift (a row that suspends nothing, 1 day after it was written); kept while it stands. Who lifted: removed |

## Tables of messages

Rules: [messages.md](messages.md#message-log). `bot` alone has rights on the two message tables.

| Table | Personal data: purpose, retention, on erase |
|---|---|
| `message_log_message`, `message_log_version` | author and content: let staff see what a removed or edited message said; `MESSAGE_LOG_RETENTION_DAYS` from posting, at most 30; **deleted** on erase |
| `automod_state` | who saved the ban action: accountability; while that action stands; removed on erase, in "my data" |

- **Erase** removes every stored message of the member in that server and drops those still queued. Every write of
  content, an edit's too, takes the member's privacy lock; the insert compares the time in the message id with the
  tombstone **in the same statement**, so nothing posted before a deletion the member asked for is stored again. What
  they post afterwards is recorded.
- **Export:** the member's own stored messages (channel, times, versions), nobody else's, read in pages and written in
  files under the upload limit.
- **Purge:** messages past the retention, those of channels now ignored, and those of members gone longer than the member
  grace. Until then, staff can read what a member who left or was banned had removed. It **deletes in batches** of at most
  1,000 messages, each committed: the daily purge runs the hook again, in a transaction of its own, until a run deletes
  none, so a backlog keeps its progress. One delete over a whole backlog could pass the statement timeout and fail every
  day: nothing past its retention would be removed, and, as the core purges only after every module has, members who left
  would stop being purged in every server.
- A removed server loses all three tables' rows. Turning the module off stops new rows; old ones expire.
- **Members are told:** the replies of `/bot data` link the server's privacy policy address
  ([messages.md](messages.md#harmful-content-and-members-under-age)).

## Tables of joining and roles

Rules: [joining-roles.md](joining-roles.md#stored-data).

| Table | Personal data: purpose, retention, on erase |
|---|---|
| `member.pending` (new column; empty means unknown) | to see screening end; as the member row; kept while the member is in the server, as the id and roles are |
| `temporary_role` | server, member, role, who gave it, end: to remove the role on time; until 1 day after it is closed; **kept while open**, so that erasing does not make a role permanent; the giver is removed |

The member's temporary roles (role, end; no staff id) are part of "my data". A removed server loses all of it.

## Data hooks

```ts
data: {
  fields: [{ table, column, purpose, retention, onErase: 'delete' | 'anonymize' | 'keep', keepReason?, keepFor? }],
  export(ctx, { guildId, userId }): ExportSection[] | AsyncIterable<ExportSection>,
  erase(ctx, { guildId, userId }, at, tx): EraseReport,
  purge(ctx, now, tx): PurgeReport,
  expire?(ctx, now, tx): PurgeReport,
  eraseGuild(ctx, guildId, tx): void,
}
```

All hooks are **idempotent**, take the clock as an argument (`erase` the time the deletion was confirmed, the same when
its tombstone is applied again) and run for every installed module, enabled or not. Erase
hooks build their filter with **one shared helper** that never builds one without `user_id`, nor without `guild_id` for a
table that has it.

An `export` that may hold much yields it a part at a time, sections of one name being joined. The files are made and
sent one by one, `my-data-<n>.json`, each before more is read, so that one file at a time is in memory. At most two
members' files are made at once. Discord takes files for the 15 minutes of the interaction: an export that took longer
would end there, be closed as not delivered and could be asked for again.

`purge` and `expire` are run again, each run in a transaction of its own, **until one reports `deleted: 0`**: a run does
a bounded part of the work, and `deleted` counts only rows it removed. Work that only anonymizes gets no second run.
`expire` is the part of `purge` that goes by the age of the row alone, with no departure or setting: it is what runs on
a [restored database](#backups), and a module without it removes nothing there.

- The core declares the core tables the same way; a missing `data` stops the boot.
- The schema test covers every `bigint`, `text`, `varchar`, `json` and `jsonb` column of the application schema, arrays
  of them included: each is either declared or on an explicit list of columns that hold no person.
- Setting schemas hold role and channel ids, **never member ids**: a module that needs those uses a table of its own.
- `audit_event.detail` never holds the id of a person. A row about a person names them in `actor_id` (actor kind `member`
  or `panel`) or in `target_id` with target kind `member`.

## "My data"

| Step | Rule |
|---|---|
| Who | only the member about their own data, in the server where it is stored; staff cannot request it for someone else. Open to blocked members; no command rule, deny or module switch applies |
| Export | JSON with one section per module, attached to an ephemeral follow-up (several files above the upload limit); never in a channel others read. Other people's ids and text are left out, the reasons a member wrote on blocks they set included, as they are about another person. It holds the person's suspension (dates) and the cases they made (kind, date, no member id) beside their own cases (number, kind, state, dates, reason, no staff id) ([moderation.md](moderation.md#what-each-person-sees)). Once per hour per member and server. The attachment link and the follow-up are never logged or stored: only the request id and sizes are logged |
| Erase | asking creates a `privacy_request` (`awaiting_confirmation`). The confirm button carries only its id (which fits the `custom_id` short id): the request is read from the database, and the member who clicked, the server, the status and an age under 5 minutes by the database clock must all match. **The user id is never taken from `custom_id`.** A confirmation is refused while an earlier deletion of that member in that server is still to run, and one deletion can be confirmed per hour, member and server. In one transaction the status becomes `pending` and the tombstone is written; then one job runs every `erase` hook, one transaction per module, the core last |
| Kept | the moderation case history keeps its link to the person (see below); ledger entries keep their numbers and lose the link; a bot block stays while active |
| Mirror | preferences are deleted; the id and roles of someone still in the server are mirrored again, as authorization needs them |
| Audit | rows are pseudonymized: `p:` and the keyed hash (HMAC-SHA-256, hex) of server and user, so that pseudonyms do not link two servers ([runtime.md](runtime.md#audit-functions)) |
| Record | a `privacy_request` and a tombstone; partial failure keeps the request open and retries |

**Case history (OD-37):** after an erase or after leaving, moderation cases keep the link to the person for **1 year**
(default, configurable; legitimate interest, so that leaving or erasing does not reset the history), or until an active
punishment ends if that is later. This **never extends the normal retention of a case**: a case
that reaches the end of its own retention earlier is removed then (OD-43). Only the history is kept (number, type,
reason, author, dates): attached evidence is removed at the erase unless a punishment is active. The erase and the leave purge set when the link ends;
the purge removes it then. Coming back cancels the timer started by leaving, not one started by an erase. A host states
this in its privacy policy.

**Purge** is one scheduled job a day, running every `purge` hook; expired blocks are removed by it. The core's hook
takes departed members 100 at a time and runs until it deletes none, one transaction each, so that a large backlog keeps
its progress when the job runs out of time or is cut off.

A member is purged when `left_at` plus the **current** grace is past: no purge date is stored for a member, so a change
of `MEMBER_GRACE_DAYS` also reaches members who already left. A removed server differs: its date is fixed at departure
([runtime.md](runtime.md#server-departure-dates)).

**Leaving a server:** data is purged after the grace period (default 30 days, host configuration
`MEMBER_GRACE_DAYS`, [kept in the database](runtime.md#server-departure-dates)), except the case history and an active
block. **Bot removed:** after the same period **all data of the server is deleted, `audit_event` and case history
included**; coming back cancels it.

**Backups:** their retention is host configuration, and the host states in its privacy policy within how long erased
data is gone from every copy, counting every layer (for example a server image that contains a dump). A tombstone inside
the database would be lost by restoring an older backup, so the operator exports tombstones apart from the backups, keeps
them longer than that period, and the restore procedure reapplies them before the bot starts. A one-shot run of the
`bot` configuration does both: `export` writes the tombstones (ids, scope, time) to a file, `apply` reads that file and
runs the erase hooks for each entry. The file holds ids of people and is protected like a backup.

`export` keeps what the file it finds holds beside what the database holds, drops entries older than
`TOMBSTONE_RETENTION_DAYS` by the database clock and never writes over a file it cannot read: a restored database lacks
the newer deletions until they are applied. It writes aside, as `<file>.<random>.partial`, and moves that into place; an
export that is killed can leave the partial file, which holds the same ids: delete it. `apply` checks the whole file
first and skips an entry whose tombstone the database already holds, so that what the member created after that deletion
is not deleted again. Every other entry of the file is run, also one past `TOMBSTONE_RETENTION_DAYS`: only `export`
drops those.

**After a restore**, the tombstones are applied and **what is past its age is removed** (the `expire` hooks and the
core's retention by age) before the bot starts. Departed members and servers wait for the daily purge: the restored
database may hold as gone who came back after the backup was made, until the bot has synchronized. A full image of a
server holds the message tables, whose dumps leave their data out (`pg_dump --exclude-table-data`, as the backup
instructions say). A host who keeps them counts its backup retention into what its privacy policy states.

**Only an explicit erase writes a tombstone**; what the retention purge removed is not replayed. Restoring a backup can
therefore bring such data back. The bot sees the departure again and purges it after at most one more grace period, which
a host counts in the period its privacy policy states.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| DT-1 | Export: whose data goes into the file and who receives it |
| DT-2 | Erase and purge: irreversible deletion, scope and server isolation |
| DT-3 | Evading a block or punishment through erase or leaving |
| DT-4 | Backups, restore and tombstones |
| DT-5 | Migrations that delete or rewrite personal data |

## Test plan (risk paths)

- Export holds the requester's data only, in that server only; no log line holds an attachment link.
- A confirm button used by another member, in another server, twice or after 5 minutes erases nothing and writes no
  tombstone.
- Erase twice gives the same result, runs for disabled modules and keeps exactly what the table above keeps.
- Case link: kept at 1 year minus a day, removed after it, kept while a punishment is active; deleting a server leaves
  no row of it, audit included.
- Purge boundaries with an injected clock; nothing of another server is touched.
- Restore an older backup, reapply tombstones: the erased data is gone again.
- Schema test fails on a user column without a declaration. End to end: export, then erase.
