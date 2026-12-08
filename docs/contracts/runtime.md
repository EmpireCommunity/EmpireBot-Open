# Contract: configuration, secrets and database access (T-22)

Status: **proposed**, pending threat model (T-23). Risk: High (secrets, personal data).
Decisions: OD-6 (PostgreSQL, no Redis, `bot` and `web`), OD-23 with D2 (one area per application), OD-31 (roles, areas
and secrets loading are defined before the database is created), D8 (separate development application).

## Configuration

- Only the config module reads the environment. It validates everything with Zod at start and exits with code 78 and
  the **names** (never values) of what is missing or wrong.
- A secret is read from the file named by `NAME_FILE`, or from `NAME`. Both set: refuse to start. Files are preferred.
- Secret values are wrapped so that printing or serializing them shows `[redacted]`; the logger also redacts by key.
- Per-server settings live in the database, never in the environment.
- Development and production use different Discord applications, databases and secrets.

## Secrets per process

A process receives only its row. It **refuses to start** if it is given a secret marked "never".

| Secret | `bot` | `web` | `migrate` |
|---|---|---|---|
| Discord bot token | yes | **never** | never |
| OAuth client secret | never | yes | never |
| Session key (hashes session and CSRF values) | never | yes | never |
| Pseudonym key (anonymizes records on deletion) | yes | never | never |
| Database password | `bot` role | `web` role | `migrator` role |

The command deploy step is a one-shot run of the `bot` configuration. `web` never calls Discord with a bot token
([jobs.md](jobs.md)). Rotation: replace the file, restart the process; changing the session key ends every session.
Changing the pseudonym key breaks the link between old and new pseudonyms, so it is rotated only after an exposure.

## Database layout

One database area per application, nothing shared with another application. Inside it:

| Schema | Holds | Changed by |
|---|---|---|
| `empirebot` | application tables | migrations |
| `empirebot_jobs` | pg-boss (schedules and internal jobs of `bot`) | installed and upgraded by `migrate`; `bot` runs it with `migrate: false` |

## Database roles

Created by whoever operates the database (a Compose init script when self-hosting), **not** by migrations.

| Role | Login | Used by | Rights |
|---|---|---|---|
| `empirebot_owner` | no | nobody | owns both schemas and every object |
| `empirebot_migrator` | yes | `migrate` only | member of the owner role; the only one that changes structure |
| `empirebot_bot` | yes | `bot` | DML table by table; DML in `empirebot_jobs`; no DDL |
| `empirebot_web` | yes | `web` | DML only on panel tables; **no access** to `empirebot_jobs` |

- No application role is superuser or has `CREATEDB`, `CREATEROLE`, `REPLICATION` or `BYPASSRLS`.
- `PUBLIC` loses `CONNECT` on the database and `CREATE` on `public`. Each role has a fixed `search_path`, a connection
  limit and a statement timeout. Password authentication uses SCRAM.
- **Grants live in the migration that creates the object**, one table at a time. No blanket or default privileges.
- `audit_event`: both roles get `INSERT` and `SELECT` only. Pseudonymizing and purging go through two
  `SECURITY DEFINER` functions with a fixed `search_path`, executable by `bot` only.
- A downstream process gets its own role with the same rules (`empirebot_<host>`).

| Table group ([data.md](data.md)) | `bot` | `web` |
|---|---|---|
| Discord mirror (`guild`, roles, channels, members, staff names, sync state) | read, write | read |
| Settings (language included), module switches, grants, command rules | read, write | read, write |
| Panel sessions and OAuth flows | delete, read of user and expiry (erase, purge) | read, write |
| `action_request` | read, insert, update, delete | insert chosen columns, read |
| Blocks, outbox, privacy requests, tombstones | read, write | none |
| Module tables with member data | per module | none, unless a panel page declares it |

## Health

Each process answers a health check on a port that is not published. `bot` is healthy only with the gateway connected
and the database reachable; `web` only with the database reachable. Health output carries no configuration values.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| RT-1 | Secret files, their loading, redaction and the "never" refusal |
| RT-2 | Role separation, grants and the `SECURITY DEFINER` functions |
| RT-3 | The `migrate` step, which alone can change structure |

## Test plan (risk paths)

- Missing, duplicated or forbidden secret stops the process; no value appears in any output.
- Against a real PostgreSQL: each role is refused every operation outside the table above (`web` cannot read a module
  table or the jobs schema; neither role can update or delete audit rows directly or run DDL).
- pg-boss runs, schedules and cleans with `empirebot_bot` rights only (to confirm at T-27).
- A new table without an explicit grant is unreachable by both roles.
