# Contracts

Written before the code of every High-risk area. A contract is **proposed** until its threat model has no open Critical
or Major finding and the maintainers approve. The phase 0 contracts listed below, packages included, were reviewed for
security before code and **approved by the maintainers on 2026-12-08**. Threat models are not kept in this repository.
`OD-n` and `D-n` refer to the maintainers' decision log.

| Contract | Subject | Task | Sensitive surfaces |
|---|---|---|---|
| [packages.md](packages.md) | packages, publication on npm, composition, migrations, i18n | T-21 | PK-1 to PK-5 |
| [module.md](module.md) | module manifest and interaction pipeline | T-22 | MD-1 to MD-4 |
| [permissions.md](permissions.md) | staff capabilities, resolution and hierarchy | T-22 | PM-1 to PM-4 |
| [data.md](data.md) | data v1, retention and "my data" | T-22 | DT-1 to DT-5 |
| [jobs.md](jobs.md) | requests between processes and Discord actions | T-22 | JB-1 to JB-4 |
| [panel.md](panel.md) | panel login, session and API | T-22 | PN-1 to PN-5 |
| [runtime.md](runtime.md) | configuration, secrets and database roles | T-22 | RT-1 to RT-3 |
| [moderation.md](moderation.md) (**proposed**) | punishments, cases, staff limit | F1 | punishments, staff powers, personal data |
| [messages.md](messages.md) (**proposed**) | message events: automod, message log and later consumers | F1 | message content, automatic punishment, bot output |

A change to a contract is announced to those who build on it and states the migration path.

## Changes proposed for the module system (T-28)

The maintainers accepted the product choices behind them on 2026-12-08 (OD-54), and the text was reviewed for security
the same day. It stays **proposed** until the maintainers approve it; the code is audited again at the first review.

| Change | Contracts | Builders affected and migration path |
|---|---|---|
| `AuthorizationRequest` becomes a union; actors `panel` and `system`; `InteractionRoles` becomes `InteractionContext` with the thread parent | permissions | gateway and every caller of `authorize`; types only, nothing published yet |
| Command rules only restrict; cooldown-only rows; permission revision | permissions, data, panel, runtime | new migration (nullable `effect`, `permission_revision`); the panel is not built yet |
| Role mirror rules and what a stale mirror allows | permissions | gateway and `bot-db` |
| Core commands under `/bot`; modules off by default; sample module series | module | bot factory, apps; no server has data yet |
| Audit functions, member data details, host settings | data, runtime | new migration and configuration keys with defaults |
| `action_request`, its executor and route wait for the first action type | jobs, panel | the panel leaves out `GET /actions/{id}` |
| Plural and gender keys; coverage thresholds | packages | `i18n` check and CI |
| Deleting a role or channel keeps its `allow` rules | permissions, panel, jobs | mirror delete query; no schema change |
| Server departure dates set by the database | runtime, permissions, data | new migration; `bot` loses the write on `purge_after` |
| Two-factor can be turned off only in development | runtime, permissions | `APP_PROFILE`; a development setup sets it |

## Changes proposed for the verification page

**Proposed**: it needs the maintainers' approval and a security review of the text.

| Change | Contracts | Builders affected and migration path |
|---|---|---|
| One page records the two-factor login, with no session; the panel's login, session and API wait | panel, permissions | `web`; nothing published yet |
| The login flow is kept in a cookie and derived values, not in `oauth_flow` | panel, data, runtime | no table and no purge job, for the panel login too |
| `web` loses the reads and writes it does not use until the panel is built; the database dates `staff_verification` | runtime, panel, permissions | new migration; the role tests change with it |
| New `web` configuration keys; `bot` reads `PUBLIC_URL`; `createWebApp` takes its ports | panel, runtime, packages | `.env.example`, Compose file, apps |

## Changes proposed for moderation

**Proposed**: [moderation.md](moderation.md) lists what it changes in the permissions, module, runtime and data
contracts ([table](moderation.md#changes-this-makes-elsewhere)). Builders affected: `core`, `db`, `gateway` and the apps;
new migrations and configuration keys with defaults; nothing published yet. [Temporary bans](moderation.md#temporary-bans)
add a migration, a queue (run `migrate` before the new `bot`) and no configuration key or new permission.

## Requirements already fixed for later contracts

Not written yet. Each of these contracts must include its rows.

| Contract (phase F1) | Requirement |
|---|---|
| The first action type (F1) | The [conditions of `action_request`](jobs.md#action_request): table, row-level security and grants in one change |
| The first mass action | An absolute maximum of targets for one action |
| `roles.md` (T-35) | A role menu's `custom_id` or selected value is accepted only if the role is in the set configured in the database for that menu |
| `roles.md` (T-35) | The verification role gives nothing beyond viewing and speaking |
| `roles.md` (T-35) | Every way of giving a role (staff, self-assigned, reaction, verification, automatic) follows [role contents](permissions.md#role-contents), checked when the role is given |
