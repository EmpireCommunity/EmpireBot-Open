# Contract: moderation

Status: **proposed**. Risk: High (punishments, staff powers, personal data). Decisions: OD-35 (recent two-factor), OD-37
(case history), OD-43 (retention, punishment limit), OD-61 (minimal scope). Discord facts checked 2026-12-24.
Points marked *(proposed)* wait for the maintainers.

**In:** ban, kick, mute (Discord timeout), warn, their undo, numbered cases, member history, a limit per staff member.
**Out:** temporary bans *(proposed)*, mass actions, votekick, appeals, automatic punishment, notes, evidence, public
notice, voice moderation, a settings panel. The contract that adds a mass action sets an absolute maximum of targets.

The module is `moderation`, off until turned on. No new gateway intent. Bot permissions: `BanMembers`, `KickMembers`,
`ModerateMembers`. Everything else follows [module.md](module.md), [permissions.md](permissions.md),
[data.md](data.md), [jobs.md](jobs.md) and [runtime.md](runtime.md).

## Capabilities and commands

| Command | Options (required unless in brackets) | Capability | Sensitive |
|---|---|---|---|
| `/moderation ban` | `user`, `reason`, [`delete`: none (default), 1 hour, 1 day, 7 days] | `moderation.ban` | yes |
| `/moderation unban` | `user`, `reason` | `moderation.ban` | yes |
| `/moderation kick` | `user`, `reason` | `moderation.kick` | yes |
| `/moderation mute` | `user`, `duration`: 1 min, 10 min, 1 hour, 1 day, 1 week, 28 days; `reason` | `moderation.mute` | yes |
| `/moderation unmute` | `user`, `reason` | `moderation.mute` | yes |
| `/moderation warn` | `user`, `reason` | `moderation.warn` | yes |
| `/moderation unwarn` | `case` (number), `reason` | `moderation.warn` | yes |
| `/moderation history` | `user`, [`page`] | `moderation.history` | no |

All answer ephemerally, after a deferred response, with a 3 s cooldown. The manifest sets no
`defaultMemberPermissions`, so a role granted a capability sees the command without the Discord permission.

`reason` is 1 to 512 characters after trimming, without control characters (the rule of the member block). A user who
is not in the server can be named by id, for a ban or an unban. `kick`, `mute` and `warn` need a member.

## Code

The service is in `bot-domain` (later modules punish through it), its SQL in `bot-db`, the commands in `bot-modules`.
Discord is reached through a port declared in `bot-contracts`, implemented by `bot-gateway` and injected by the app:
member state, whether the bot may act on the member, ban state, ban, unban, kick, set or clear a timeout, send a direct
message. The bot part receives the service; no library object reaches it.

## Order of a punishment

1. The [pipeline](module.md#interaction-pipeline): block, module on, `authorize` (grants, recent two-factor), cooldown,
   input.
2. The service calls `authorize` again **with the target**: not oneself, the owner or the bot; actor and bot above the
   target ([hierarchy](permissions.md#hierarchy-actions-on-a-member-or-a-role)).
3. It asks Discord what it needs: whether the member is there, and whether the bot may act (permission; a member with
   `Administrator` cannot be timed out). A refusal here sends nothing and writes no case.
4. **Reservation**, one transaction: lock the server's case counter; refuse a suspended actor or one at the
   [limit](#limit-and-suspension); take the next number; insert the case as `pending`.
5. Ban and kick: the direct message, **before** the call, since afterwards there may be no shared server.
6. The Discord call, with the audit log reason.
7. One transaction: the case becomes `applied` or `failed`, with the message outcome and the `audit_event` row.
8. Mute: the direct message. Reply to the staff member: case number, result, whether the message arrived.

A warning has no Discord call: step 4 inserts it `applied` with its audit row, then the message is sent.

| Failure | Result |
|---|---|
| Direct message refused (50007, 50278, 40003), over 5 s, or any error | recorded as not sent; never retried, never blocks the punishment |
| Discord refuses the call (403, 404, 400) | case `failed` and closed, staff told why; if the member got the message, a second one says it was not applied |
| Timeout or 5xx, result unknown | the bot reads the state back; if it cannot, the case stays `pending` for recovery |
| Database fails at 4 | nothing happens in Discord |
| Database fails or process stops after 4 | the case stays `pending`; recovery decides |
| 429 | the library waits; no retry loop of our own |

**Recovery**, at start and in the daily job, for cases `pending` for over 2 minutes: it reads Discord and **never
calls an action again**. Ban found: `applied`, else `failed`. Timeout with the case's end: `applied`, else `failed`.
Kick: `unknown` (absence does not prove it), shown as such in history. When Discord cannot be read, the case waits.
Recovery writes the audit row and sends no message.

**Idempotency:** the case stores the interaction id, unique per server, so a redelivered interaction answers with the
existing case. A server has at most one open ban and one open mute per member (a partial unique index): a second one is
refused, naming the open case. An open case that Discord no longer shows is first closed as lifted by hand.

**Case numbers** start at 1 per server. The counter row is updated in the reservation transaction, so two requests wait
for each other, a rollback leaves no gap and a number is never reused. No transaction is held across a Discord call.

## Undo

`unban` and `unmute` need an open case of that kind *(proposed: the bot undoes only what it did)*; `unwarn` needs a
warning not yet voided. Same checks as above, hierarchy included, with the case's member as the target (nobody voids
their own warning). One transaction records who asked and why; then the Discord call; then the case is closed as
`lifted` (or `voided`) with its audit row. Discord answering "unknown ban" or "unknown member", or no timeout left,
closes it as `lifted by hand`. A failed call leaves the case open. No message to the member. Undo is not counted by the
limit. A case is otherwise never edited or deleted by a command.

## Changes made by hand in Discord

Discord is the truth about what is in force, and **nothing is ever applied again**. No gateway event is used: the bot
reads the state before it refuses a second ban or mute, when an undo runs, and in a daily job (`moderation.reconcile`)
over the open bans and mutes of the servers where the module is on. A ban or timeout that is gone closes the case as
`lifted by hand`. Only a definite answer closes a case: a missing permission or an unreachable Discord changes nothing.
A mute also closes when its end passes. Punishments made by hand create no case.

## Limit and suspension

A staff member may make **10 bans and kicks, together, in 10 minutes** in a server (`PUNISHMENT_LIMIT` 1 to 100 and
`PUNISHMENT_WINDOW_MINUTES` 1 to 1440, read by `bot`; host configuration, never a server setting *(proposed)*). Cases of
every state count. The count is made under the counter lock, so parallel requests cannot pass it.

The next one is refused and, in the same transaction, a row in `staff_suspension` is written. While it stands,
`authorize` refuses that person **every sensitive capability** in that server, in any module and the core, with
`actor_suspended`. The server owner is refused only over the limit and is never suspended *(proposed)*:
their row is written for the alert and suspends nothing.

Only the owner lifts it, with `/bot unsuspend user` (`core.permissions.manage`, plus an owner check in the service),
audited. After that, the count starts from the lift. Nothing lifts it by time, erase or leaving.

**Alert:** the `bot` posts it in the staff alert channel **and** sends it to the owner by direct message, apart from the
volume summary, retrying until one of the two arrives. It holds ids and codes only and mentions nobody. It applies to
the owner's refusal too.

## What each person sees

| Who | Sees |
|---|---|
| Punished member | a direct message in their saved language, else the server's: server name, kind, duration, reason, case number. No staff name *(proposed)* |
| Staff who acted | an ephemeral result: case number, state, whether the message arrived, or why it was refused |
| Holder of `moderation.history` | ephemeral, 5 cases per page, newest first: number, kind, state, date, end, author, reason (cut at 200), and totals per kind. Each read writes an audit row |
| The member, by [my data](data.md#my-data) | their cases: number, kind, state, dates, reason. No staff id |
| Everyone else | nothing |

Reasons and names are member text: escaped in replies and messages, sent with `allowedMentions: { parse: [] }` and no
link previews. The audit log reason is `#<case> <actor id> <reason>`, cut so that its **URL-encoded** form is at most
512 characters. Reason and other text are never logged or put in a job.

## Tables

Migrations of the `shared` series. `bot` reads and writes them; `web` gets no right.

| Table | Fields |
|---|---|
| `moderation_case` (server, number) | kind; member; author; reason; interaction id; state `pending`, `applied`, `failed`, `unknown`; message outcome; created, ends (mute); closed time, how (`expired`, `lifted`, `lifted_by_hand`, `voided`), by whom and why; link end and its origin (`erase`, `leave`) |
| `moderation_counter` | server, last number |
| `staff_suspension` (core: `authorize` reads it) | server, user, when, when lifted and by whom, when announced |

A kick or warning is closed when made; a mute at its end or lift; a ban when lifted; a failed case at once.

| Data | Purpose | Retention | On erase |
|---|---|---|---|
| Case: member, reason | the history of punishments | 1 year after closing, so as long as a ban stands | kept (OD-37), below |
| Case: author and who closed it | staff accountability | with the case | removed from the case (audit keeps a pseudonym) |
| Case: reason for closing | why it was undone | with the case | removed if written by the person erased |
| Suspension: user | stops a misused account | while it stands; 1 day after a lift | kept while it stands |
| Suspension: who lifted | accountability | with the row | removed |

- **Link (OD-37):** the case is deleted at the earlier of its own retention and the link end, but never while a ban or
  mute is open. Erase sets the link end to 1 year from then. The daily purge sets it to 1 year after `left_at` for
  members who left, and clears that one (never an erase's) when they are back.
- Both periods are host configuration (`CASE_RETENTION_DAYS`, `CASE_LINK_DAYS`, default 365), written by `migrate` to
  `retention_setting`.
- The purge hook runs before the core removes departed members, as the data service already orders it. It also removes
  lifted suspensions, and those of the owner once announced and past the window.
- Removing a server deletes all three. All user columns are in the module's (or the core's) data declaration.

## Audit

One `audit_event` per finished punishment or undo (`success` or `failure`), per history read and per suspension lifted:
actor, capability, member, reason and, in `detail`, the case number. Refusals are recorded by `authorize` and, for the
limit, by the service (`denied`), with the [limit on repeats](permissions.md#audit).

## Errors the staff member can get

Not allowed or two-factor needed; suspended; limit reached; target is self, owner, bot, or above the actor or the bot;
target not in the server; bot lacks the permission; already banned or muted (case); no open case to undo; no such case;
invalid reason; mirror not ready; Discord refused; failed with a reference id.

## Changes this makes elsewhere

| Where | Change |
|---|---|
| [permissions.md](permissions.md) | `authorize` reads `staff_suspension`; new refusal `actor_suspended` for sensitive capabilities of `member` and `panel` actors, owner excepted; core command `/bot unsuspend` |
| [module.md](module.md) | `HandlerContext.requestId` (the interaction id, not its token); `MessageSpec.lines`, more keys with parameters in one message |
| [runtime.md](runtime.md) | the configuration keys above; grants; two columns in `retention_setting`. A future `web` that runs `authorize` needs `SELECT` on `staff_suspension` |
| [data.md](data.md) | the three tables |

## Discord facts used

| Fact | Page under docs.discord.com/developers |
|---|---|
| Ban: `BAN_MEMBERS`; `delete_message_seconds` 0 to 604800 | `resources/guild#create-guild-ban` |
| Unban and ban list: `BAN_MEMBERS`; list in pages of up to 1000 | `resources/guild#remove-guild-ban`, `#get-guild-bans` |
| Kick: `KICK_MEMBERS` | `resources/guild#remove-guild-member` |
| Timeout: `MODERATE_MEMBERS`, up to 28 days, `null` removes it, 403 on an administrator or the owner | `resources/guild#modify-guild-member` |
| The bot kicks and bans only members whose highest role is below its own | `topics/permissions#permission-hierarchy` |
| `X-Audit-Log-Reason`: 1 to 512 URL-encoded UTF-8 characters | `resources/audit-log#audit-log-entry-object` |
| Opening many direct messages can get the bot limited or blocked | `resources/user#create-dm` |
| Codes 10007, 10026, 40003, 50007, 50013, 50278 | `topics/opcodes-and-status-codes` |
| 401, 403 and 429 count towards a block of the address (10,000 in 10 minutes) | `topics/rate-limits` |

Not stated on those pages, to confirm on a test server: that a timeout also needs the bot above the member (the bot
requires it anyway), what a ban of an already banned user answers, and whether a timeout survives leaving and returning.
