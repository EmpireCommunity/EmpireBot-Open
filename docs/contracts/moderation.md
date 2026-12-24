# Contract: moderation

Status: **proposed**. Risk: High (punishments, staff powers, personal data). Decisions: OD-35 (recent two-factor), OD-37
(case history), OD-43 (retention, punishment limit), OD-61 (minimal scope), OD-70 (temporary bans, who lifts a
suspension, no staff name in messages). Discord facts checked 2026-12-24.
Points marked *(proposed)* wait for the maintainers.

**In:** ban (permanent or temporary), kick, mute (Discord timeout), warn, their undo, numbered cases, member history, a
limit per staff member, and [punishment by a rule](#punishment-by-a-rule) for [automod](messages.md).
**Out:** changing the end of a ban, mass actions, votekick, appeals, escalation by warnings, notes, evidence, public
notice, voice moderation, a settings panel. The contract that adds a mass action sets an absolute maximum of targets.

The module is `moderation`, off until turned on. No new gateway intent. Bot permissions: `BanMembers`, `KickMembers`,
`ModerateMembers`. Everything else follows [module.md](module.md), [permissions.md](permissions.md),
[data.md](data.md), [jobs.md](jobs.md) and [runtime.md](runtime.md).

## Capabilities and commands

| Command | Options (required unless in brackets) | Capability | Sensitive |
|---|---|---|---|
| `/moderation ban` | `user`, `reason`, [`duration`: 1 hour, 1 day, 3 days, 1 week, 2 weeks, 30 days, 90 days], [`delete`: none (default), 1 hour, 1 day, 7 days] | `moderation.ban` | yes |
| `/moderation unban` | `user`, `reason` | `moderation.ban` | yes |
| `/moderation kick` | `user`, `reason` | `moderation.kick` | yes |
| `/moderation mute` | `user`, `duration`: 1 min, 10 min, 1 hour, 1 day, 1 week, 28 days; `reason` | `moderation.mute` | yes |
| `/moderation unmute` | `user`, `reason` | `moderation.mute` | yes |
| `/moderation warn` | `user`, `reason` | `moderation.warn` | yes |
| `/moderation unwarn` | `case` (number), `reason` | `moderation.warn` | yes |
| `/moderation history` | `user`, [`page`] | `moderation.history` | no |

All answer ephemerally, after a deferred response, with a 3 s cooldown. The manifest sets no
`defaultMemberPermissions`, so a role granted a capability sees the command without the Discord permission.

`reason` is 1 to 512 characters after trimming, without control characters, line breaks included. A user who
is not in the server can be named by id, for a ban or an unban. `kick`, `mute` and `warn` need a member.
A ban without `duration` is **permanent**; there is no "permanent" choice. With it, the ban is **temporary**: the bot
lifts it at its end ([expiry](#temporary-bans)).

## Code

The service is in `bot-domain` (later modules punish through it), its SQL in `bot-db`, the commands in `bot-modules`.
Discord is reached through a port declared in `bot-contracts`, implemented by `bot-gateway` and injected by the app:
member state, whether the bot may act on the member, whether it holds `BanMembers` (no request), ban state, a page of
the ban list, ban, unban, kick, set or clear a timeout, send a direct message. A second port posts
[what staff must be told](#telling-staff), implemented with the core's alert delivery. The bot part receives the
service; no library object reaches it.

## Order of a punishment

1. The [pipeline](module.md#interaction-pipeline): block, module on, `authorize` (grants, recent two-factor), cooldown,
   input.
2. The service calls `authorize` again **with the target**: not oneself, the owner or the bot; actor and bot above the
   target ([hierarchy](permissions.md#hierarchy-actions-on-a-member-or-a-role)).
3. It asks Discord what it needs: whether the member is there, and whether the bot may act (permission; a member with
   `Administrator` cannot be timed out). For a temporary ban, also whether the user is already banned: one that no open
   case accounts for is refused (`banned_outside`), so that a temporary ban never gives an end to a ban the bot did not
   make. A refusal here sends nothing and writes no case.
4. **Reservation**: first `authorize` once more, without the interaction, so that the roles the mirror holds now count,
   since a rate limit may have held step 3. Then one transaction: lock the server's case counter; refuse a suspended actor or one at a
   [limit](#limit-and-suspension); take the next number; insert the case as `pending`, with its end for a mute or a
   temporary ban: the database's time of the reservation plus the duration.
5. Ban and kick: the direct message, **before** the call, since afterwards there may be no shared server.
6. The Discord call, with the audit log reason. It is aborted 60 s after the reservation: a call held by a rate limit is
   never sent later.
7. One transaction, only for a case still `pending`: it becomes `applied`, `failed` or `unknown`, with the message
   outcome and the `audit_event` row.
8. Mute: the direct message. Reply to the staff member: case number, result, whether the message arrived.

A warning has no Discord call: step 4 inserts it `applied` with its audit row, then the message is sent.

| Failure | Result |
|---|---|
| Direct message refused (50007, 50278, 40003), over 5 s, or any error | recorded as not sent; never retried, never blocks the punishment |
| Discord refuses the call (403, 404, 400; not 404 on a kick) | case `failed` and closed, staff told why; if the member got the message, a second one says it was not applied |
| 404 on a kick | `unknown`, never `failed`: the library repeats a call after a 5xx or a timeout, and the first may have worked |
| Timeout, 5xx or abort, result unknown | the bot reads the state back and decides as recovery does; if it cannot read, the case stays `pending` |
| Database fails at 4 | nothing happens in Discord |
| Database fails or process stops after 4 | the case stays `pending`; recovery decides |
| 429 | the library waits, up to the abort; no retry loop of our own |

**Recovery** runs at start for every `pending` case, and every 5 minutes for those over 2 minutes old, whether the
module is on or off. It reads Discord and **never calls an action again**. [The case's ban](#which-ban-is-lifted), or
a timeout ending within 1 s of the case's end: `applied`. Anything else: `unknown`, shown as such in history; a kick is
always this. An `unknown` permanent ban or mute that is not in force is closed at once as `not_found`; one that is in
force stays open. A temporary ban that is not in force stays open until a later read (reconciliation, or the expiry at
its end) finds it gone too, since Discord may still carry out a call that was aborted. A mute whose member left is `unknown` and stays
open. When Discord cannot be read, the case waits. Recovery writes the audit row and sends no message.

**Idempotency:** the case stores the interaction id, unique per server, so a redelivered interaction answers with the
existing case. A server has at most one open ban and one open mute per member (a partial unique index): a second one is
refused, naming the open case. A `pending` case refuses a new punishment of the same kind for that member, or its undo,
with "in progress", while other kinds go on; if older than
2 minutes, it goes through recovery first. An `applied` or `unknown` open case that Discord no longer shows is closed
[as found gone](#changes-made-by-hand-in-discord) before a new one; a `pending` case is never closed that way.

**One at a time:** the ban, the unban and the [expiry](#temporary-bans) of one member of a server never run together in
the process. A command that meets one running answers "in progress"; the expiry leaves the case to its next run.

**Case numbers** start at 1 per server. The counter row is updated in the reservation transaction, so two requests wait
for each other, a rollback leaves no gap and a number is never reused. No transaction is held across a Discord call.

## Punishment by a rule

A rule of the bot ([automod](messages.md#automatic-punishment)) punishes through this service, never around it, with a
mute or a temporary ban, and only while this module is on. It follows the [order of a punishment](#order-of-a-punishment),
with these differences:

| Point | Rule |
|---|---|
| Actor | `{ kind: 'system', origin: <the rule> }` ([system origins](permissions.md#system-origins)), with the member as target in both `authorize` calls, so never the owner or the bot; a mirror that is not fresh refuses. No two-factor, no staff limit, no suspension |
| Case | **a rule and no author**: the new column `rule` holds the origin. It is not an erased author. History shows "by a rule"; the reason is a fixed text per rule in the server's language, **never any message content** |
| Audit log reason | `#<case> <rule> <reason>`, cut as any other |
| Audit rows | actor `system`, the rule, also when recovery or expiry writes them |
| Idempotency | the interaction id is `automod:<message id>`: an event delivered again answers with the same case. An open mute or ban of the member refuses a second one. A rule leaves a member who is being unbanned, unmuted or punished by a moderator; no moderator waits for a rule until the rule's case is written, and a ban a lift overtakes before its call is not made |
| Undo | `/moderation unmute` and `unban`, as for any case. A message posted before the member's last undo starts no new punishment, also when staff undid it in Discord itself; the two clocks get 5 s of slack. An unmute or unban with no answer counts only if Discord no longer shows the punishment, and a case closed as not found was never lifted |
| Member | the same direct message as a staff punishment |
| Staff | told on the route of the change alerts, ids and codes only: each automatic punishment, or that Discord did not confirm it, also when only recovery settles it; the first refusal over a limit in a window; and that bans stopped, this one to the owner by direct message too. Each process tells that bans stopped again, at the first ban asked of it, until staff heard it |

A member already timed out in Discord with no case is left alone: the rule's mute would replace that timeout.
The service itself refuses the owner, the bot, whoever is above the bot and [staff](permissions.md#staff-roles), and no
origin of the `moderation` module counts as a rule. The roles and channels a server exempts in the settings are the
rule's to spare before it asks ([automod](messages.md#threads-exempt-roles-and-channels)).

The answer says which was done: where bans are stopped a rule that asked for a ban gets a mute, which deletes no
message. A rule's origin that declares `moderation.ban` declares `moderation.mute` too, or gets `not_allowed` there.
It can also answer `in_progress`, with or without a case number, while another punishment or a lift of the member is under
way, and it rejects when the database fails: a rule catches that, and takes its action for not done.

**Limits**, counted over the cases with a rule, per server, in `PUNISHMENT_WINDOW_MINUTES`, under the case counter's lock,
apart from those of staff, and for cases of every state:

- **bans:** at most `AUTOMOD_LIMIT` (default 10, the number of OD-43). When automatic bans reach it, no rule bans in that
  server any more and a mute is given instead, until someone who may choose the ban sets it again
  ([automod](messages.md#automatic-punishment)). A new window does not bring bans back, nor does a restart; saving the
  ban again does, and the bans are counted from then. Only the moderation service resumes them, for a member who holds
  `moderation.ban`, two-factor included, and it writes an audit row.
- **mutes:** at most `AUTOMOD_LIMIT` too, counted apart, so that stopped bans still leave mutes. Past it nobody is
  punished; the messages are still deleted.

## Temporary bans

Discord has no end for a ban: the bot keeps it in the case (`ends_at`) and lifts the ban then. A ban with no `ends_at`
is permanent and nothing ever lifts it by itself. **Expiry only lifts: it never bans.**

The job `moderation.expire` runs every 5 minutes and takes the temporary bans that are due: `applied` or `unknown`, open,
end passed, in a server the bot is in. A `pending` one is [recovery](#order-of-a-punishment)'s first. The job holds no
data and no job is made per ban, so a lost, repeated or late job loses nothing: the case rows are the schedule. One run
at a time in the process; it stops taking cases when its time runs out. In normal operation a ban is lifted within
5 minutes of its end, never before it.

**No server holds up another.** The read and the removal are each aborted after 10 s, and at the job's own signal. A run
takes at most 20 cases of a server before it has served the others, and starts after the last server served.
Within a server, the cases that never failed, or failed longest ago, go first, so that one that always fails does not hold
the others.

For each due case, after taking the member ([one at a time](#order-of-a-punishment)) and reading the case again:

1. `authorize` with `{ kind: 'system', origin: 'moderation.expiry' }` and `moderation.ban`, **without a target**: the
   audit row of a refusal then names nobody, and a banned person has no place in the hierarchy.
2. The bot holds `BanMembers`; if not, nothing is asked of Discord.
3. It reads the ban. None: the case closes as `expired`. Not [the case's](#which-ban-is-lifted): it closes as
   `replaced`, the ban stays and staff are told.
4. It removes the ban, with the audit log reason `#<case> expired`, aborted 10 s after the read ended: what the read
   showed is not trusted for longer. Done or "unknown ban": the case closes as `expired`.

| At the end of a ban | What happens |
|---|---|
| Process down | the first run after it is back lifts every ban whose end passed, however long ago |
| Module turned off | lifted all the same: turning a module off does not make a temporary ban permanent, and the member was told its end |
| Author suspended, without the capability, gone or erased | lifted all the same: the end belongs to the case, not to its author |
| Bot removed from the server | nothing can be asked. Back within the grace period, the bot lifts what is overdue; after it the server's data is deleted and the ban stays in Discord until staff lift it |
| Server unavailable, Discord unreachable, mirror not fresh, `authorize` refuses | nothing changes; tried again at the next run |
| Bot without `BanMembers` | no request; the rest of that server's cases wait for the next run |
| 429 | the library waits, up to the abort; no retry loop of our own |
| Read failed, removal refused, or its result unknown | the case stays open and is tried again at the next run, which reads first |

Each of these, and a refusal by `authorize`, leaves the rest of that server's cases to the next run. There is no last
attempt: an open case is tried until it closes.

### Which ban is lifted

A ban is **the case's** when its reason is exactly what the bot sends for that case: `#<case> <author id> <reason>`,
[cut the same way](#what-each-person-sees), or, for a [case by a rule](#punishment-by-a-rule), `#<case> <rule> <reason>`
and nothing else. Only when the author was erased from the case may the id be any user id; **a case with no author
because of a rule is not an erased one**.
Recovery uses the same test. A ban made again by hand, or by another tool, carries another reason or none, so it stays.
**When the bot cannot say that the ban is the case's, it leaves it** and tells staff. A ban replaced between the read and
the removal, at most 10 s, is removed with it. Staff who copy the bot's whole reason into a ban of their own get it lifted
at the end of the case; to make a ban permanent, use `/moderation unban`, then `/moderation ban`.

A ban made by hand between the check of step 3 and the call, at most 60 s, is replaced by the case's or stays in its
place; the reason read at the end decides, as for any other.

`/moderation unban` is a staff member's order about the person, not an expiry: it lifts the ban in force while the case
is open, as for a permanent one.

### Telling staff

Two things are told, one line per case with its number and the member's id, **only the number when the member erased
their data**, on the route of the [change alerts](jobs.md#change-alerts) (the staff alert channel; the owner by direct
message when there is none or posting fails), with no mention:

- a temporary ban **still open 1 hour after its end**, once, after that run's attempt (module on or off);
- a case closed as `replaced`: the ban in Discord is not this case's, so it stays until staff lift it.

`expiry_alerted_at` is set when a line is delivered, and cleared when a case that was told closes as `replaced`. A server
gets one message per run and at most 20 lines per alert window; the rest is a count, and counts as told. An undelivered
message is tried once per window. When both routes are refused, it counts as told and is logged: refused means 403 or 404
in the channel, or no channel set, and 50007 or 50278 from the owner. These messages neither count for the volume of the
change alerts nor close their window, so a change of grants is still posted alone.

### Closing states and audit

| Closed as | When | `audit_event` |
|---|---|---|
| `expired` | the bot lifted it at its end, or found it gone once the end had passed | actor `system` `moderation.expiry`, or the rule for a ban a rule made, `success`, whoever noticed (expiry, reconciliation or a command) |
| `lifted` | a staff member's unban, also one found done later | the staff member, as today |
| `lifted_by_hand` | an `applied` case found gone before its end | none |
| `replaced` | at the end, the ban in force is not the case's | actor `system` `moderation.expiry`, or the rule, `failure` |
| `not_found` | an `unknown` case found not in force before its end | as written when it was settled |

A ban still open 1 hour after its end also gets one `failure` row, when staff are told. [Audit](#audit) says what these
rows leave out for a member who erased their data. A case is closed by one conditional update, with its row in
the same transaction, so it closes once.

### Races

| Meeting | Result |
|---|---|
| Expiry and `/moderation unban` | one at a time per member. An unban after the expiry finds no open case; an expiry after the unban finds the case closed. An unban that was never confirmed leaves its request: if the expiry finds the ban gone it closes as `lifted`, naming who asked; if the expiry removes the ban it closes as `expired` |
| Expiry and a new `/moderation ban` | refused as `already` while the case is open and the ban is in force, "in progress" while the expiry holds the member. A ban already gone closes the old case, then the new one is made |
| Expiry and recovery | different states: the expiry skips `pending` |
| Expiry and the daily reconciliation | both may see the ban gone; the conditional update lets one close it, with the same result |
| Redelivered or overlapping job | the second finds the case closed or the member taken |
| Two processes | not a supported state ([one instance](jobs.md#rule)). The case closes once, but the one-at-a-time rule does not reach across processes: a new ban made through the other one within the 10 s is lifted |

### Changing the end

Not offered. To shorten, lengthen or make permanent: `/moderation unban`, then `/moderation ban`. It costs no new
command, state or audit row, and both steps are in the history. The new ban counts for the limit and sends a new message.

## Undo

`unban` and `unmute` need an open case of that kind, `applied` or `unknown`: the bot undoes only what it asked for.
`unwarn` needs a warning not yet voided, and is one transaction. Same checks as above, hierarchy included, with the
case's member as the target (nobody voids their own warning). For `unban` and `unmute`, one transaction records who asked
and why; then the Discord call, aborted after 60 s like a punishment; then the case is closed as `lifted` with its audit
row. A ban or timeout already gone before the call closes the case [as found gone](#changes-made-by-hand-in-discord). "Unknown ban" in answer to the
call closes it as `lifted`, since we asked for it. A refused call leaves the case
open and clears the recorded request; an unknown result keeps it. A timeout is assumed to survive leaving and returning
(to confirm on the test server), so a member who left is no answer about a mute: its case stays open until its end, when the daily purge closes it. Until then
`unmute` and a new `mute` answer that the target is not in the server, also when it is the call that says "unknown
member", which clears the recorded request. An open case with a recorded undo request whose
punishment is gone closes as `lifted`, with the audit row naming who asked. No message to the member. Undo is not counted
by the limits. A case is otherwise never edited or deleted by a command.

## Changes made by hand in Discord

Discord is the truth about what is in force, and **nothing is ever applied again**. No gateway event is used: the bot
reads the state before it refuses a second ban or mute, when an undo runs, at the end of a temporary ban, and in a daily
job (`moderation.reconcile`) over the open bans and mutes of every server the bot is in, **module on or off**, so that a
ban lifted by hand while the module is off does not stay open, and kept, for ever. Only an `applied` or `unknown` case
whose ban or timeout is gone is closed, never a `pending` one. Only a definite answer closes a case: a missing permission
or an unreachable Discord changes nothing, and neither does a muted member who left. After a read that fails, the daily
job leaves the other cases of that kind, ban or mute, in that server for its next run. A mute also closes when its end
passes: the daily purge does it, module on or off. Punishments made by hand create no case.

A case found gone closes as `lifted` when an undo was asked for, else `expired` when its end has passed, else
`lifted_by_hand` if it was `applied` and `not_found` if it was `unknown`: what was never confirmed, such as a mute whose
call was not made before the member left, is not said to have been lifted by someone.

**Bans are read in pages** by the daily job, not one request each: it asks for up to 1000 bans after the id just below
the lowest user still to check, leaves open every ban the page shows, and asks again (no more when the page holds fewer
than 1000). **An absence in a page only makes a candidate**: before its case is closed, that one ban is read, and only
"unknown ban" closes it. A page or a ban that cannot be read closes nothing.

## Limit and suspension

A staff member may make **10 bans and kicks, together, in 10 minutes** in a server (`PUNISHMENT_LIMIT` 1 to 100 and
`PUNISHMENT_WINDOW_MINUTES` 1 to 1440, read by `bot`; host configuration, never a server setting). Cases of every state
count. The count is made under the counter lock, so parallel requests cannot pass it.

The next one is refused and, in the same transaction, a row in `staff_suspension` is written. While it stands,
`authorize` refuses that person **every sensitive capability** in that server, in any module and the core, with
`actor_suspended`. The server owner is refused only over the limit and is never suspended *(proposed)*:
their row is written for the alert and is marked as **suspending nothing**. The mark, not who owns the server today, says
what a row does: a former owner is not suspended by it after ownership moves. Going over the limit again, no longer as
owner, turns it into a suspension. **The mark never goes back**, except on a row already lifted: an owner's refusal does
not change a row that suspends and stands, it only asks for the alert again.

**All cases:** also at most 30 cases of any kind per staff member in the same window (or `PUNISHMENT_LIMIT` if higher),
counted in the same step. Over it the request is refused, without suspension.

Only the owner lifts a suspension, with `/bot unsuspend user` (`core.permissions.manage`, plus an owner check
in the service), audited. After that, both counts start from the lift. Nothing lifts it by time, erase or leaving. The
owner is never suspended, so `/bot unsuspend` on themselves, or on anyone whose row suspends nothing, answers
`not_suspended` and restarts no count.

**Alert:** the `bot` posts it in the staff alert channel **and** sends it to the owner by direct message, apart from the
volume summary. It is retried once per alert window until the owner's arrives, or Discord refuses it and the channel's
arrived. It holds ids and codes only and mentions nobody. It applies to the owner's refusal too. What was already
tried is kept in memory: after a restart, a notice that is not done may be posted again, in the channel too.

## What each person sees

| Who | Sees |
|---|---|
| Punished member | a direct message in their saved language, else the server's: server name, kind, duration, reason, case number; for a temporary ban also the date it ends, for a permanent one that it has no end. No staff name |
| Staff who acted | an ephemeral result: case number, state, for a ban its end or "permanent", whether the message arrived, or why it was refused |
| Holder of `moderation.history` | ephemeral, 5 cases per page, newest first: number, kind, state, date, end, how and when it closed, author, reason, and totals per kind. A ban shows its end or "permanent", open or closed. The reason is cut at 200 characters after escaping, never inside an escape, so a page always fits one message. Each read writes an audit row |
| The member, by [my data](data.md#my-data) | their cases: number, kind, state, dates (made, end, closed), how it closed, reason, no staff id; a permanent ban has no end date (`null`); their own suspension (dates, and whether it suspends); the cases they made (kind, date, no member id) |
| Everyone else | nothing |

History checks the capability only, not hierarchy, and hides the author when staff read their own cases. It names staff
and members as `ID <number>`, never as a mention.

Reasons and names are member text: escaped in replies and messages, sent with `allowedMentions: { parse: [] }` and no
link previews. The audit log reason is `#<case> <actor id> <reason>` (`#<case> <rule> <reason>` for a case by a rule),
cut so that its **URL-encoded** form is at most
512 characters. Reason and other text are never logged or put in a job. What was sent to Discord, the reason and the
staff id, stays in its audit log for 45 days, beyond an erase: a host says so in its privacy policy.

## Tables

Migrations of the `shared` series. `bot` reads and writes them; `web` gets no right.

| Table | Fields |
|---|---|
| `moderation_case` (server, number) | kind; member; author **or** rule, never both (neither once an author is erased); reason; interaction id; state `pending`, `applied`, `failed`, `unknown`; message outcome; created, ends (mute, temporary ban; empty for a permanent one); undo asked by whom and why; closed time, how (`expired`, `lifted`, `lifted_by_hand`, `replaced`, `voided`, `not_found`); when staff were told about its expiry; author erasure mark; link end and its origin (`erase`, `leave`) |
| `moderation_counter` | server, last number |
| `staff_suspension` (core: `authorize` reads it) | server, user, when, whether it suspends, when lifted and by whom, when announced |

A kick or warning is closed when made; a mute at its end or lift; a ban when lifted, at its end or when replaced; a failed
case at once.

| Data | Purpose | Retention | On erase |
|---|---|---|---|
| Case: member, reason | the history of punishments | 1 year after closing, so as long as the case's ban stands | kept (OD-37), below |
| Case: author | staff accountability, the limits | with the case | removed from the case (audit keeps a pseudonym); a case made in the last 24 hours, the largest window, is only marked: the limits keep counting it, history hides the author, and the first daily purge after that removes it |
| Case: who asked to undo or closed it | staff accountability | with the case | removed from the case |
| Case: reason for closing | why it was undone | with the case | removed if written by the person erased |
| Suspension: user | stops a misused account | while it stands; 1 day after a lift; one that suspends nothing, 1 day after it was written | kept while it stands |
| Suspension: who lifted | accountability | with the row | removed |

- **Link (OD-37):** the case is deleted at the earlier of its own retention and the link end, but never while a ban or
  mute is open. Erase sets the link end to 1 year from then. The daily purge sets it to 1 year after `left_at` for
  members who left, and clears that one (never an erase's) when they are back.
- An open temporary ban is treated as any open ban: an erase or leaving does not lift or shorten it, the expiry still has
  the member's id, and the case is not deleted before it closes, also when the link end comes first.
- Both periods are host configuration (`CASE_RETENTION_DAYS`, `CASE_LINK_DAYS`, 1 to 3650, default 365), written by
  `migrate` to `retention_setting`, which checks the range, like `MEMBER_GRACE_DAYS`.
- The purge hook closes mutes whose end has passed, module on or off, and removes the authors marked above.
- The purge hook runs before the core removes departed members, as the data service already orders it.
- Suspensions are a table of the core, and the core's daily purge removes them: one that suspends only 1 day after it was
  lifted; one that suspends nothing, once announced, 1 day after it was written, by its mark and not by who owns the
  server now.
- Removing a server deletes all three. All user columns are in the module's (or the core's) data declaration.

## Audit

**Every** row written for a case after its member erased their data has no target and no reason, whatever wrote it
(settlement, undo, failed undo, expiry, reconciliation); the case number in the detail leads to the case.

One `audit_event` per finished punishment or undo (`success`, or `failure` for `failed` and `unknown`), per history read
and per suspension lifted: actor, capability, member, reason and, in `detail`, the case number and state. Refusals are
recorded by `authorize` and, for the limits, by the service (`denied`), with the [limit on repeats](permissions.md#audit).

## Errors the staff member can get

Not allowed or two-factor needed; suspended; limit reached; in progress; target is self, owner, bot, or above the actor or the bot;
target not in the server; bot lacks the permission; already banned or muted (case); already banned without a case, so
no temporary ban (`banned_outside`); no open case to undo; no such case;
invalid reason; mirror not ready; Discord refused; failed with a reference id. Also: Discord could not be read before
anything was asked of it (`discord_unavailable`), so nothing was written or sent; Discord did not confirm an undo
(`unconfirmed`), so the case stays open. A limit that suspends says so, and that the server owner lifts it. From
`/bot unsuspend`: only the owner may (`owner_only`), and there is no suspension to lift (`not_suspended`).

## Changes this makes elsewhere

| Where | Change |
|---|---|
| [permissions.md](permissions.md) | `authorize` reads `staff_suspension`, only rows that suspend; a `system` actor is limited to the origins its module declares; new refusal `actor_suspended` for sensitive capabilities of `member` and `panel` actors, owner excepted; core command `/bot unsuspend` |
| [module.md](module.md) | `HandlerContext.requestId` (the interaction id, not its token); `MessageSpec.lines`, more keys with parameters in one message, where a parameter may have a maximum length the renderer applies after escaping; recovery, expiry, reconciliation and the purge of this module also run where it is off |
| [runtime.md](runtime.md) | the configuration keys above; grants; two columns in `retention_setting` with range checks. A future `web` that runs `authorize` needs `SELECT` on `staff_suspension` |
| [data.md](data.md) | the three tables; "my data" holds the person's suspension and the cases they made |
| [jobs.md](jobs.md#scheduled-work) | an expiry may be a scheduled job over the due rows instead of one job per row; queue `moderation.expire` |
| [messages.md](messages.md) | automod punishes through this service; the column `rule` comes with that change, in its own migration |

## Discord facts used

| Fact | Page under docs.discord.com/developers |
|---|---|
| Ban: `BAN_MEMBERS`; `delete_message_seconds` 0 to 604800; no parameter for an end | `resources/guild#create-guild-ban` |
| Unban, one ban (404 when there is none) and ban list: `BAN_MEMBERS`; list in pages of up to 1000, by ascending user id, `after` an id | `resources/guild#remove-guild-ban`, `#get-guild-ban`, `#get-guild-bans` |
| Kick: `KICK_MEMBERS` | `resources/guild#remove-guild-member` |
| Timeout: `MODERATE_MEMBERS`, up to 28 days, `null` removes it, 403 on an administrator or the owner | `resources/guild#modify-guild-member` |
| The bot kicks and bans only members whose highest role is below its own | `topics/permissions#permission-hierarchy` |
| `X-Audit-Log-Reason`: 1 to 512 URL-encoded UTF-8 characters | `resources/audit-log#audit-log-entry-object` |
| Opening many direct messages can get the bot limited or blocked | `resources/user#create-dm` |
| A ban carries its `reason` and `user`, no date and no author | `resources/guild#ban-object` |
| Audit log entries are kept for 45 days | `resources/audit-log` |
| Codes 10007, 10026, 40003, 50007, 50013, 50278 | `topics/opcodes-and-status-codes` |
| 401, 403 and 429 count towards a block of the address (10,000 in 10 minutes) | `topics/rate-limits` |

Not stated on those pages, to confirm on a test server: that a timeout also needs the bot above the member (the bot
requires it anyway), what a ban of an already banned user answers **and whether it replaces the stored reason**, whether
a timeout survives leaving and returning, that a ban's `reason` is the header as sent (if not, recovery says `unknown`
and no temporary ban is lifted: each closes as `replaced`), the precision of the timeout end Discord returns, and a 28
day timeout with the bot's clock ahead. **No release with temporary bans before the two ban facts are confirmed**: if a
second ban made by hand keeps the first reason, the test of [which ban is lifted](#which-ban-is-lifted) does not see it,
and this contract changes first.
