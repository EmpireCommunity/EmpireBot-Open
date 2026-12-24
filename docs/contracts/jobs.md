# Contract: jobs and Discord actions (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code. Risk: High (staff powers, bot
output). Decisions: OD-6 (PostgreSQL, no Redis), OD-19, OD-25, OD-35 (recent two-factor), OD-36 (change records and
alerts). Discord facts checked 2026-12-08 with the `discord-dev` plugin
(including its "one token, several processes" blueprint).

Sections changed for the module system are **proposed** until the maintainers approve them ([README](README.md)).

## Rule

**Only the `bot` process holds the bot token and talks to Discord as the bot.** One gateway session, one instance,
deploys stop the old one before starting the new one. `web` (and any downstream host) asks through the database. No
other process opens a gateway connection or a bot REST client. (A member's own OAuth token used by `web` is not the
bot token.)

## Two queues

| Queue | For | Who writes |
|---|---|---|
| `action_request` table | requests from another process, with a result | `web`, downstream hosts, `bot` |
| pg-boss (`empirebot_jobs`) | schedules, expiry and internal work of `bot` | `bot` only |

### pg-boss queues

Creating a queue with its own table is a structure change, and `bot` has no right to make one.

| Rule | Detail |
|---|---|
| Declared in code | each module lists its queues in its [manifest](module.md); no queue name comes from data (not one per server or member) |
| Created by `migrate` | `createQueue` for every declared queue, a dead letter queue before the queues that use it; later runs apply changed options with `updateQueue`. Policy and partitioning cannot change: that takes a new queue name |
| `bot` never manages queues | no `createQueue`, `updateQueue` or `deleteQueue` in application code; a declared queue missing from the database stops the boot |
| No partitioned queues | `partition` stays off: such a queue gets its own table |
| `migrate` finishes the upgrade | it starts pg-boss with supervision and scheduling off. pg-boss may leave index builds to run in the background, and only an instance with `migrate` on runs them: the step waits until every one is completed and fails otherwise |
| Rights of `bot` | after every install or upgrade `migrate` grants exactly this (there are no default privileges): `USAGE` on `empirebot_jobs`; `SELECT`, `INSERT`, `UPDATE`, `DELETE` on the pg-boss tables; `EXECUTE` on the pg-boss functions it uses. Never `TRUNCATE`, `TRIGGER`, `REFERENCES` or `ALL`. `web` gets nothing there, and no function of the schema is `SECURITY DEFINER` |
| Retention | `retentionSeconds` (a job not finished, counted from when it may start) and `deleteAfterSeconds` (after it ends) are at most the 7 days of [data.md](data.md). `migrate` sets 7 days when a queue omits them (the library default of the first is longer) and refuses a larger value or `deleteAfterSeconds: 0`, which never deletes; the boot refuses such a manifest too. Options given when a job is sent or scheduled obey the same limits |
| Content | job and schedule data carry ids, codes, numbers and times only: no names, network addresses (the same rule the logger applies), message content or other text (a job that needs text reads it from the domain row). The same holds for what a job stores when it ends: a failure keeps an error code, not the error message or stack. The one exception: when a job expires or the process shuts down, pg-boss stores a constant text of its own, with no variable data |
| Options of `bot` | `migrate: false`; queue statistics and warning storage stay off (the first creates a table per day, the second can store query values); `reindex: false` (index maintenance needs ownership and is the operator's) |

pg-boss itself registers one internal queue when its scheduler starts: a row, no table. So `bot` keeps `INSERT` on the
queue list, and the database stops it from creating a table, not a plain queue. That internal queue keeps the library's
retention; it holds schedule names and keys only. Read in pg-boss 12.41.0; confirmed
against a real database at T-27 and again on each major upgrade.

## `action_request`

F0 has no producer, so it creates neither the table nor the executor. The first action type brings, in one change, the
table, its row-level security, its grants, the executor and `GET /actions/{id}`; nothing may insert before all of it.

Conditions of that change:

- **One migration, one transaction**: the table, `ENABLE` **and** `FORCE ROW LEVEL SECURITY`, its policies and grants.
- A test shows that `web` reads no row of another producer and cannot write `producer` or `created_at`.
- `bot` refuses to start when the table exists without `relrowsecurity` and `relforcerowsecurity`.

| Column | Rule |
|---|---|
| `id` | UUID |
| `producer` | set by the database (`DEFAULT current_user`); producers have no right to write it |
| `target` | `bot` (default) or a downstream host |
| `type`, `payload` | a type registered by a module, with a Zod schema; unknown type is rejected |
| `guild_id`, `actor` | who asked: `{ kind, userId, sessionId? }` |
| `idempotency_key` | unique per producer |
| `created_at` | set by the database (`DEFAULT now()`); producers have no right to write it. The deadline is `created_at` plus the lifetime of the type (default 60 s for requests a person is waiting on) |
| `status` | `pending`, `running`, `succeeded`, `failed`, `rejected`, `expired`, `unknown` |
| `result`, `error_code`, `finished_at` | written by the executor; minimal data (ids, codes) |

Each type declares: allowed producers, required capability, `retry: 'safe' | 'never'`, lifetime, and
`keepPayload: false` when it carries text, which clears the payload at the end.

**What a producer can touch** ([runtime.md](runtime.md)): it inserts only `id`, `target`, `type`, `payload`,
`guild_id`, `actor` and `idempotency_key`, and **row-level security lets it read only its own rows**. A host that
executes requests also reads and updates the rows targeted at it. No `SECURITY DEFINER` function inserts into this
table (the producer would become the owner role). `NOTIFY` from any role only wakes the executor.

## Execution

1. Producer inserts the row and sends `NOTIFY` in the same transaction. `NOTIFY` only wakes; the executor also polls.
2. Executor claims with `FOR UPDATE SKIP LOCKED`.
3. **Checks again at execution time**, trusting nothing in the row: deadline not passed; producer allowed for the type
   and not switched off; payload valid; server allowed; module enabled; actor authorized, with hierarchy, role contents
   and recent two-factor verification ([permissions.md](permissions.md)); bot has the Discord permission; every channel,
   role and member belongs to that server; the producer is within its rate limit. Each producer is allowed as few types
   as possible. The `bot` configuration can **switch off one producer** at once: its rows end `rejected`.
4. Calls Discord, writes the result and the audit entry (with the producer).

| Situation | Behavior |
|---|---|
| Executor stops mid-action | a stale `running` row is retried only if `retry: 'safe'`, else marked `unknown` and shown to staff |
| Sending a message | `nonce` (up to 25 characters) with `enforce_nonce`, which deduplicates only for a few minutes: still `never` retried after that |
| Add or remove role, ban, unban | repeating is harmless: `safe` |
| 429 | the library waits as told; no own retry loop |
| 403, 404 | final failure, never retried (invalid requests count toward a block of the whole IP) |
| 401 | the process exits with code 78; no retry |
| Bot offline | rows expire; nothing old runs later |

- Moderation and role changes send `X-Audit-Log-Reason` (1 to 512 characters, URL-encoded) with the actor id and the
  staff reason.
- Messages default to no mentions; a type that mentions says so and needs the actor's right to mention.
- Bulk actions are one request with a target list and limits, a confirmation before it and a per-target result.
- Interaction replies never go through this table: the `bot` answers its own interactions.

## Scheduled work

Expiry (bans, roles) is a row in a domain table plus either a pg-boss job with a start time, rebuilt from the rows at
start, or a scheduled job that takes the rows that are due
([temporary bans](moderation.md#temporary-bans) use the second). Either way a lost job loses nothing and an expiry
survives restarts. It reads Discord first: expiry or a rebuild **never re-applies** something staff already lifted by
hand. [Temporary roles](joining-roles.md#temporary-roles) use the second too (queue `roles.expire`). A mute ends in Discord by itself. Jobs are idempotent and claimed atomically. Command registration is a deploy step, never a job.

The core has two queues. `core.erase` runs one confirmed deletion of a member's data; its job holds the id of the
request only, and a failure is retried with a growing wait. `core.purge` is the daily retention purge, at 03:23 UTC.
Each start of `bot` and each purge queue again a confirmed deletion that has not run.

## Change alerts

The database records every change to grants, command rules, settings and module switches, whatever process wrote it,
and leaves a notice in `change_notice` ([runtime.md](runtime.md#change-records)). The `bot` reads the notices and posts
the **sensitive** ones in the server's **staff alert channel**: grants or command rules of a sensitive capability, module
switches, settings keys a module declares sensitive, and a change of the alert channel itself.

- The alert channel (`guild_alert_channel`) is written **only by `bot`**, by a command that needs
  `core.permissions.manage`; the panel cannot change it. A change is announced in the previous channel too.
- A server gets at most as many changes of the alert channel in one window as the volume threshold below:
  further ones are refused and nothing is written, so that every change made is announced and the messages of the moves
  stay bounded. The server owner is never refused, so they can always take the alerts back. Changes of one server are
  made one at a time, each announced in the channel the one before it set.
- The schema version of a module's settings alone decides how the rest is read, so a change of it is announced whatever
  keys changed with it, from any role: in an update, or by removing the settings and writing them again. So are, from a
  role other than `bot`, settings created, removed or rewritten without a change of keys. A direct message says which
  server it is about.
- With no channel configured, or when posting fails, the `bot` sends the server owner a direct message and the setup
  diagnostics report it.
- Alerts are part of the core, not a module: no switch turns them off. Ids and capability names only, no mentions.
- Other contracts post on this route too ([temporary bans](moderation.md#telling-staff),
  [automod](messages.md#automatic-punishment), the [read limit](messages.md#reading) of the message log). Those messages neither count for the volume below nor close its window,
  so a change of grants is still posted alone.
- Only the database trigger writes notices: no application role can insert one, so every alert reflects a change that
  happened.
- One alert comes from the role mirror and not from a notice: deleting a role or channel left a command with
  [no existing allowed one](permissions.md#command-rules). Command key and ids only, same volume limit. It is best
  effort; the setup diagnostics keep reporting the command.
- **Volume:** above a threshold of sensitive changes in one server (default: 10 in 10 minutes; host configuration,
  never a panel or server setting), the `bot` posts **one summary per window** instead of one message per change: each
  distinct capability, module and settings key once, with its count and the database role, and "see the audit log". The
  same limit applies to the direct messages to the owner.
- A notice is deleted once it is in a posted message. One older than 7 days is deleted at a failed attempt to post it,
  never before one, so it can outlast 7 days; of a server the bot left, without an attempt. What is dropped unannounced
  is counted in the log. Notices wait while the bot is offline.

## Results

The panel reads `status` by id, only for requests of a server where the reader has the matching capability. Rows are
deleted 7 days after they end.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| JB-1 | Trust placed in a row, in its producer and in the actor it names |
| JB-2 | Replay, duplication and late execution of destructive actions |
| JB-3 | Mass or mention-bearing output requested by another process |
| JB-4 | Reading results of another server or producer; text kept in payloads |

## Test plan (risk paths)

- A producer cannot set `producer` or `created_at`, change a row's status, read another producer's rows or request a
  type it is not allowed. A switched-off producer's rows are rejected.
- A change made directly with the `web` database role still produces a record and an alert.
- Many changes in one window produce summaries, and a different sensitive change among them is still named.
- An actor who lost the role between request and execution is rejected.
- A target from another server is rejected.
- Expired rows never run; the same idempotency key runs once; two executors never run one row.
- Crash simulation: `safe` types retry, `never` types end `unknown`.
- Queues, with the real database roles: after `migrate` on an empty database and on an upgrade, every declared queue
  exists, no background index build is left and `bot` runs a scheduled job without a permission error; as `bot`,
  creating a partitioned queue fails and leaves nothing behind.
- Rights, with the real roles: `bot` is refused `CREATE TABLE` in `empirebot_jobs` and holds no `TRUNCATE`, `TRIGGER` or
  `REFERENCES` there; `web` has no `USAGE` on the schema; no function in it has `prosecdef = true` (`create_queue`
  included).
- A queue, send or schedule option above the retention limits is refused; a failed job stores a code and no error text.
