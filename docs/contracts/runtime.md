# Contract: configuration, secrets and database access (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code.
Risk: High (secrets, personal data).
Decisions: OD-6 (PostgreSQL, no Redis, `bot` and `web`), OD-31 (roles, databases and secrets loading are defined before
the database is created), OD-34 (one database per application), OD-36 (change records), D8 (separate development
application).

Sections changed for the module system are **proposed** until the maintainers approve them ([README](README.md)).

## Configuration

- Only the config module reads the environment. It validates everything with Zod at start and exits with code 78 and
  the **names** (never values) of what is missing or wrong.
- A secret is read from the file named by `NAME_FILE`, or from `NAME`. Both set: refuse to start. Files are preferred.
- **Outside development, files only** (`SECRETS_FILES_ONLY=true`, as the Compose file sets): then a secret given as
  `NAME` stops the start, because environment variables are visible to container inspection and child processes. A
  secret read from `NAME` is removed from the process environment after loading, which keeps it from child processes but
  not from what the system recorded at start.
- A secret is one line. Only the line ends at its end are removed and nothing is trimmed: an empty value, a space at
  either end or a control character anywhere is refused. The script that creates the database roles applies the same
  rule.
- Secret values are wrapped so that printing or serializing them shows `[redacted]`; the logger also redacts by key.
- The session and pseudonym keys have at least 32 characters; a shorter one stops the start.
- `APP_PROFILE` is `production` (default) or `development`.
- `REQUIRE_STAFF_TWO_FACTOR` is `true` by default. `false` is accepted **only** with `APP_PROFILE=development` and
  without `SECRETS_FILES_ONLY=true`; anywhere else it stops the start (exit 78). When accepted, every start logs a warning.
- `MEMBER_GRACE_DAYS` (default 30, from 1 to 3650) is read by `migrate`.
- `TOMBSTONE_RETENTION_DAYS` (default 45, from 1 to 3650) is read by `bot`: how long a deletion is remembered for a
  [restore](data.md#my-data), which has to be longer than the oldest backup the host can restore.
- `ALERT_SUMMARY_THRESHOLD` and `ALERT_WINDOW_MINUTES` (default 10 and 10, each from 1 to 1440) are read by `bot`: the
  volume above which [change alerts](jobs.md#change-alerts) become one summary.
- `PUNISHMENT_LIMIT` (default 10, from 1 to 100) and `PUNISHMENT_WINDOW_MINUTES` (default 10, from 1 to 1440) are read
  by `bot`: the [punishment limit](moderation.md#limit-and-suspension). Host configuration, never a server setting.
- `CASE_RETENTION_DAYS` and `CASE_LINK_DAYS` (default 365, each from 1 to 3650) are read by `migrate`, which writes them
  to two columns of `retention_setting`, `case_retention_days` and `case_link_days`, each with a range check
  ([moderation.md](moderation.md#tables)).
- `MESSAGE_CONTENT_INTENT` (`true` or `false`, default `false`) is read by `bot`: whether it asks Discord for message
  content ([messages.md](messages.md#intents-and-permissions)).
- `MESSAGE_LOG_RETENTION_DAYS` (default 7, from 1 to 30) is read by `migrate`, which writes it to
  `retention_setting.message_log_retention_days`. `bot` reads that column and **refuses to start** (exit 78) when
  `TOMBSTONE_RETENTION_DAYS` is less than it plus 1 day: an erase has to outlast every message it covers.
- `AUTOMOD_LIMIT` (default 10, from 1 to 100) is read by `bot`: the
  [limits of automatic bans and mutes](moderation.md#punishment-by-a-rule).
- The keys of the web listener and login are in [panel.md](panel.md#configuration).
- Per-server settings live in the database, never in the environment.
- Development and production use different Discord applications, databases and secrets.

## Database logs

The database logs **no error detail, statement value or parameter**: `log_error_verbosity=terse`,
`log_min_error_statement=panic`, `log_parameter_max_length=0`, `log_parameter_max_length_on_error=0`. The Compose file
sets them, and a host with its own PostgreSQL sets the same: an error quoting a row would put text in a log that no erase
reaches. `bot` and `web` warn at start, naming each one that differs.

## Secrets per process

A process receives only its row. It **refuses to start** if it is given a secret marked "never".

| Secret | `bot` | `web` | `migrate` |
|---|---|---|---|
| Discord bot token | yes | **never** | never |
| OAuth client secret | never | yes | never |
| Session key (hashes session and CSRF values; derives the login flow values) | never | yes | never |
| Pseudonym key (anonymizes records on deletion) | yes | never | never |
| Database password | `bot` role | `web` role | `migrator` role |

The command deploy step is a one-shot run of the `bot` configuration. `web` never calls Discord with a bot token
([jobs.md](jobs.md)). Rotation: replace the file, restart the process; changing the session key ends every session.
Changing the pseudonym key breaks the link between old and new pseudonyms, so it is rotated only after an exposure.

## Database layout

The bot has **its own database**, with its own roles, shared with no other application. Inside it:

| Schema | Holds | Changed by |
|---|---|---|
| `empirebot` | application tables | migrations |
| `empirebot_jobs` | pg-boss (schedules and internal jobs of `bot`) | installed and upgraded by `migrate`, which also creates the [queues](jobs.md#pg-boss-queues); `bot` runs it with `migrate: false` |

## Database roles

Created by whoever operates the database (a Compose init script when self-hosting), **not** by migrations.

| Role | Login | Used by | Rights |
|---|---|---|---|
| `empirebot_owner` | no | nobody | owns both schemas and every object |
| `empirebot_migrator` | yes | `migrate` only | member of the owner role; the only one that changes structure |
| `empirebot_bot` | yes | `bot` | DML table by table; DML in `empirebot_jobs`; no DDL |
| `empirebot_web` | yes | `web` | DML only on the tables it needs (below); **no access** to `empirebot_jobs` |

- No role of the bot is a member of predefined server roles (such as `pg_read_server_files` or
  `pg_execute_server_program`), and none is allowed to change `session_replication_role`.

- No application role is superuser or has `CREATEDB`, `CREATEROLE`, `REPLICATION` or `BYPASSRLS`. `bot` and `web` do not
  start with a role that has one of these, or is a member of the owner role, of the migrator role or of a predefined
  role that reaches the server's files and programs or all data.
- The migration runner does `SET ROLE` to the owner role on every connection it opens, so the host needs no role setting
  for it. A connection that did not do it has none of the owner's rights.
- There is no TLS to a remote database yet: the database stays on a private or local network.
- `PUBLIC` loses `CONNECT` and `TEMPORARY` on the database and `CREATE` on `public`, so no application role creates a
  table, temporary ones included; only the owner role (and so `migrate`) can. Each role has a fixed `search_path`, a
  connection limit and a statement timeout. Password authentication uses SCRAM.
- **Grants live in the migration that creates the object**, one table at a time. No blanket or default privileges.
- `audit_event`: both roles get `INSERT` and `SELECT` only, and **no right to write `producer` or `at`**, which the
  database fills (`DEFAULT current_user`, `DEFAULT now()`). Pseudonymizing and purging go through two `SECURITY DEFINER`
  functions.
- Those two functions: `REVOKE EXECUTE ... FROM PUBLIC` (PostgreSQL grants it by default), then `EXECUTE` for `bot` only;
  fixed `search_path` ending in `pg_temp`; schema-qualified names; they validate their arguments
  ([below](#audit-functions)).
- `action_request` (not in F0: [jobs.md](jobs.md#action_request)) has **row-level security**, created with it: `bot` sees every row; `web` selects and inserts only rows whose `producer`
  is itself; a downstream executor also selects and updates the rows targeted at it. A downstream migration series adds
  the grants and policies of its own role.
- A downstream process gets its own role with the same rules (`empirebot_<host>`).

**Until the panel is built (proposed),** `web` serves only the
[verification page](panel.md#first-version-the-verification-page), so a migration takes back every right it does not
use. It keeps:

- `SELECT` on `guild`, `guild_role`, `member`, `member_role`, `guild_sync`, `permission_grant` and `staff_verification`,
  and on `guild_module` only if the eligibility check reads it;
- on `staff_verification`, `INSERT` on the user id column only and `DELETE`, no `UPDATE`: the database dates the record.

The audit log, settings, command rules and every other table are closed to it, reads included. The table below is what
the panel needs; its migration grants those rights again.

| Table group ([data.md](data.md)) | `bot` | `web` |
|---|---|---|
| Discord mirror (`guild`, roles, channels, members, staff names, sync state) | read, write; **no delete on `guild`** ([`purge_audit`](#audit-functions) removes it) | read |
| Settings (language included), module switches, grants, command rules | read, write | read, write |
| `staff_verification` | read, delete | read, write |
| Panel sessions | delete, read of user and expiry (erase, purge) | read, write |
| `action_request` | read, insert, update, delete | insert chosen columns, read own rows |
| `audit_event` | insert (not `producer`, `at`), read | insert (not `producer`, `at`), read |
| `change_notice` | read, delete (no insert) | none |
| `guild_alert_channel` | read, write | read |
| `permission_revision` | read, write | read, insert, update |
| `retention_setting` | read | none |
| Blocks, outbox, privacy requests, tombstones | read, write | none |
| Module tables with member data | per module | none, unless a panel page declares it |
| `staff_suspension`, `moderation_case`, `moderation_counter` ([moderation.md](moderation.md#tables)) | read, write | none |
| `message_log_message`, `message_log_version`, `automod_state` ([messages.md](messages.md#tables)) | read, write | none; no other role either on the message tables |
| `temporary_role` ([joining-roles.md](joining-roles.md#stored-data)) | read, write | none |

A future `web` that runs `authorize` needs `SELECT` on `staff_suspension`.

A trigger on `permission_revision` accepts an insert only with revision 0, and an update only when it keeps the value or
adds 1 and keeps the server: an update never takes a revision back. `bot` can still delete the row, to remove a
server's data; `web` cannot.

## Audit functions

| Function | Does | Refuses |
|---|---|---|
| `pseudonymize_audit(guild, user, pseudonym)` | replaces the user's id in `actor_id` (actor kind `member` or `panel`) and in `target_id` (target kind `member`) of that server; returns the count | a null argument; a pseudonym that is not `p:` and 64 hex digits |
| `purge_audit(guild)` | with `null`, removes audit rows older than 1 year by the database clock (no cutoff is passed in); with a server, removes its audit rows, its change notices and its `guild` row | a server with no `guild` row, with `left_at` null, or with `purge_after` still ahead of the database clock; a server that any other table of the application schema still names, tombstones aside |

`pseudonymize_audit` also clears `reason` on every row it rewrites: reasons of blocks and refusals are text about the
person or written by them. The application computes the pseudonym and passes the result: **the pseudonym key never
reaches the database**.

`purge_audit(guild)` runs in the caller's transaction, after the caller has removed every other row of the server: a row
left behind, such as one of a module whose erase hook did not run, fails the whole purge instead of being lost by a
cascade. `bot` has no `DELETE` on `guild`, so a server row goes only this way, and never before its grace has passed.

### Server departure dates

The guard above is worth nothing if its caller sets the dates, so **the database sets them**.

- A `BEFORE INSERT OR UPDATE` trigger on `guild`, owned by the owner role: when `left_at` goes from null to any value it
  stores `now()` and `purge_after = left_at + grace`; while the server stays left both keep their values; when `left_at`
  returns to null, `purge_after` is cleared. A date sent by the caller is ignored.
- `bot` has `INSERT` and `UPDATE` on `guild` by column, **never on `purge_after`**.
- The grace is in `retention_setting`, one row owned by the owner role, from 1 to 3650 days. `migrate` writes it from
  `MEMBER_GRACE_DAYS`; `bot` only reads it. A change applies to departures after it.

## Change records

A trigger on `permission_grant`, `command_rule`, `guild_setting` and `guild_module` runs on every insert, update and
delete. It writes an `audit_event` row (table, operation, server, key, old and new values; for settings, the module,
revision, schema version and names of the changed keys) and a `change_notice`. The notice of a setting says when its
schema version changed: in an update, or in an insert whose version differs from the one of the last removal of that
setting. An update that changes nothing, or only the author column
(an erase), writes neither. The record names the database role, not a person; the person is in the audit row the service
writes in the same transaction.

- The triggers belong to the owner role; the application roles cannot alter, disable or skip them, and none has
  `TRUNCATE`. They are part of the migration that creates each table.
- **Two trigger functions**, both with schema-qualified names and a fixed `search_path` ending in `pg_temp`.
- The audit one is **`SECURITY INVOKER`**, so `producer` is the database role that really made the change.
- The notice one is **`SECURITY DEFINER`**, so that no application role needs `INSERT` on `change_notice`. It records
  `session_user` (the login role; `current_user` would be the owner) and refuses to run for any table other than the four
  above. `REVOKE EXECUTE ... FROM PUBLIC`, with no grant to application roles: creating a trigger needs that right, so
  none of them can attach the function to a table of its own.
- The record is in the same transaction as the change: no record, no change.
- An audit row whose actor is `database` comes only from these triggers: a third trigger function, on `audit_event`,
  refuses a direct insert of one, so that no application role forges a record.
- The key of a recorded row never changes: an update that moves it is refused. A service writes an upsert, or a delete
  and an insert.
- When a whole server is deleted, its audit rows and notices are removed last, together with the server's own row, by
  [`purge_audit`](#audit-functions): deleting the recorded rows before it writes records of their own.

## Gateway connection

- A refused token (401), or a close code that never reconnects (4004, 4010 to 4014), ends `bot` with **exit 78**, so
  that the supervisor does not identify again and again.
- F0 sets no shard count. At 2,500 servers Discord refuses the single connection (close code 4011) and `bot` ends with
  exit 78: it fails closed, and sharding is needed before that.
- While Discord cannot say where to connect (the REST request fails), `bot` retries inside the process with a growing
  wait (5 s up to 5 min), staying up and unhealthy.
- When the library reports an error on the **first** gateway connection after that (for example, a refused upgrade),
  `bot` ends with exit 1 and the supervisor starts it again with its growing wait: the library keeps such a connection
  trying on its own, so a second attempt in the same process would end with two sessions handling every interaction.
- Network errors the library retries by itself (connection reset, refused or timed out, temporary name resolution
  failure) do not fail the login: `bot` stays up and unhealthy while the library keeps trying, with its own short wait.
  Later disconnections are the library's to resume.
- Before the login and after every new session (not a resume) `bot` marks the mirror of every server stale. A failure to
  mark it is retried, and the first login waits for it.
- Anything nobody caught ends the process, with only the class and code of the error in the log.

## Health

Each process answers a health check on a port that is not published. `bot` is healthy only with the gateway connected
and the database reachable; `web` only with the database reachable. Health output carries no configuration values.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| RT-1 | Secret files, their loading, redaction and the "never" refusal |
| RT-2 | Role separation, grants, row-level security, triggers and the `SECURITY DEFINER` functions |
| RT-3 | The `migrate` step, which alone can change structure |

## Test plan (risk paths)

- Missing, duplicated or forbidden secret stops the process; no value appears in any output. In files-only mode a secret
  in a variable stops it.
- Against a real PostgreSQL: each role is refused every operation outside the table above (`web` cannot read a module
  table or the jobs schema; neither role can update or delete audit rows directly or run DDL).
- `web` cannot create a table (temporary included), execute any `SECURITY DEFINER` function, insert into
  `change_notice`, write `producer`, disable a trigger, truncate, or read action rows of another producer; a change made
  with raw SQL as `web` still creates the audit row naming `web`.
- Name shadowing: in a session of the owner role holding temporary tables named like `audit_event` and `change_notice`,
  a change to a recorded table still writes to the real tables.
- pg-boss runs, schedules and cleans with `empirebot_bot` rights only, without temporary tables (to confirm at T-27).
- The audit functions refuse each case of their table; pseudonymizing one server leaves the others unchanged.
- As `bot`: a past `left_at` is replaced by the current time, writing `purge_after` or `retention_setting` is refused,
  coming back clears both dates and `purge_audit` before the grace is refused.
- `REQUIRE_STAFF_TWO_FACTOR=false` stops the start outside the development profile and logs a warning inside it.
- A new table without an explicit grant is unreachable by both roles.
