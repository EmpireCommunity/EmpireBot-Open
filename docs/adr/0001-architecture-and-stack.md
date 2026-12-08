# ADR-0001: Architecture and stack of EmpireBot-Open

- Status: **Accepted** for the stack and processes (decisions 1 to 5) and for publishing the shared code as packages
  (decision 8, maintainer decision OD-19). Layout, libraries and intents list are **Accepted** as set out in the
  [contracts](../contracts/README.md), reviewed for security before code and approved by the maintainers on 2026-12-08.
  Self-hosting (decision 11) and anything the contracts do not cover stay **Proposed**.
- Date: 2026-12-05, aligned 2026-12-08. Author: maintainers (EmpireCommunity).
- Specs: [features](../features.md), [business rules](../business-rules.md), [project structure](../project-structure.md),
  [contracts](../contracts/README.md).
- Risk: High (permissions and staff powers, personal data, virtual coin balances, supply chain).

## Context

EmpireBot-Open is a generic Discord bot that anyone can host. It combines moderation, automod, logs, leveling, a virtual
economy, events, social alerts and more, each as a feature that a server can switch on or off. It also needs a staff web
panel and must support Brazilian Portuguese and English from the start.

The project starts from scratch (no code yet), is licensed GPL-3.0, and has to stay simple to run for people who are not
infrastructure experts: one machine, one database, one command to start.

## Decision

1. **TypeScript (strict) on Node.js 24 LTS.** One language for bot and web, strong typing for a large command surface.
2. **discord.js 14** for the Discord gateway and REST. Its behavior is checked against the official Discord documentation.
3. **PostgreSQL** as the only database. Relational data (cases, balances with ledger, XP, settings per server) needs
   transactions and constraints, for example to keep coin balances consistent. No Redis: caches live in process memory and
   anything that must survive a restart is in PostgreSQL (including scheduled jobs).
4. **pnpm** as package manager, with a committed lockfile. Every dependency must be GPL-3.0-compatible.
5. **Two processes**, built from one codebase:
   - `bot`: Discord gateway connection. Registers commands, event handlers and scheduled jobs from the enabled modules.
   - `web`: staff panel and its HTTP API. Logs in with Discord OAuth, and only lets in members who hold a panel-manager role.
   There is no separate games process: Open has no game-server integration.
   Only `bot` holds the bot token. `web` asks it to act on Discord through typed requests stored in the database
   ([jobs contract](../contracts/jobs.md)).
6. **Module system.** A module declares in a manifest its commands, events, jobs, settings schema, capabilities, gateway
   intents and its part in "my data" export and delete, with separate code per process
   ([module contract](../contracts/module.md)). Each server enables or disables modules, and permissions are checked per
   command, role and channel. A module never imports another module; services used by more than one module live in
   `packages/domain`.
7. **i18n** with two catalogs, pt-BR and en, with the same keys, stored in `packages/i18n`, one namespace per module.
   Language is per server with a per-member override. No user-facing string is written inline in code.
8. **Shared code is published as packages** (`@empirecommunity/bot-*`), so another project can depend on them, add its
   own modules and its own process hosts, without copying or patching this code
   ([packages contract](../contracts/packages.md)). All packages share one version. The apps in `apps/` are thin entry
   points and are not published.

   | Path | Package | Role |
   |---|---|---|
   | `apps/bot` | not published | Discord gateway process |
   | `apps/web` | not published | staff panel process |
   | `packages/contracts` | `bot-contracts` | schemas and types: manifest, actions, panel API, capabilities |
   | `packages/i18n` | `bot-i18n` | pt-BR and en catalogs, lookup |
   | `packages/db` | `bot-db` | SQL queries, migrations and migration runner |
   | `packages/core` | `bot-core` | config, secrets, logging, health, module registry, permissions, audit, "my data", queues |
   | `packages/domain` | `bot-domain` | services used by more than one module |
   | `packages/modules` | `bot-modules` | one folder per feature module |
   | `packages/gateway` | `bot-gateway` | gateway, interaction router, command deploy, action executor |
   | `packages/web` | `bot-web` | OAuth login, sessions, panel API |
   | `packages/panel` | `bot-panel` | panel user interface |

   Registry: **npmjs.com**, public packages published by trusted publishing with provenance
   ([packages contract](../contracts/packages.md)).
9. **Libraries** (current major versions on 2026-12-07; license and maintenance checked again at the scaffold):
   discord.js 14, Fastify 5, Zod 4 at every boundary, pg-boss 12 with the `pg` 8 driver for scheduled and durable work,
   i18next 27, pino 10 with redaction, Vitest 5, React 19 and Vite 8 for the panel. Lint and tooling are tested with
   TypeScript 7, a recent major, at the scaffold. The thin SQL layer is chosen at the scaffold.

   **Note (T-25, 2026-12-08), replaces the last two sentences above:** TypeScript is pinned to 6.0.x, not 7, because
   typescript-eslint supports only versions below 6.1 and the module boundary lint is part of the scaffold. The move to 7
   happens in its own pull request once a stable typescript-eslint release supports it, with lint, typecheck, tests and
   build green. The thin SQL layer was not needed by the scaffold and is chosen with the runtime base (T-27).

10. **Gateway intents.** Each module declares what it needs; the bot asks for the union of the **installed** modules plus
    `Guilds` and `GuildMembers`. With the whole catalog installed (checked against the Discord documentation on
    2026-12-08): `Guilds`, `GuildMembers` (privileged), `MessageContent` (privileged, only if an installed module reads
    message text), `GuildMessages` (without it no message event arrives), `GuildModeration`, `GuildMessageReactions`,
    `GuildVoiceStates`, `GuildInvites`, `GuildExpressions`, `GuildScheduledEvents`, `AutoModerationExecution`.
    `GuildPresences` is never requested. Each host enables the privileged intents on its own Discord application.
11. **Self-hosting with Docker Compose** (proposed): one `compose.yaml` with `bot`, `web`, `postgres` and a one-shot
    `migrate`, configured by an `.env` file created from `.env.example` plus secret files, which are preferred for secrets
    ([runtime contract](../contracts/runtime.md)). Images are built from the repository; publishing prebuilt images is a
    later, separate decision. A host that prefers no containers can run the two Node processes and PostgreSQL by hand.

## Alternatives considered

| Option | Why not |
|---|---|
| Python (discord.py) | Mixed stack with the web panel; the team already works in TypeScript. |
| SQLite | Simpler, but weaker for concurrent writes from bot and web and for balance integrity at scale; PostgreSQL is easy enough with Compose. |
| Redis for cache and jobs | Extra service for every host; PostgreSQL and process memory are enough for the planned load. |
| One process for bot and web | A web panel crash or deploy would drop the gateway connection. Two processes keep them independent. |
| Other projects copying or merging this repository | Packages give one source of truth and updates by version, with no repeated code. |

## Consequences

- Hosts need Node 24 LTS (or Docker) and PostgreSQL.
- Two processes share one database, so migrations are owned by `packages/db` and run before either starts.
- Modules stay independent, so a server can run only what it needs, and contributors can add a module without touching others.
- Scheduled work (expiring bans and roles, reminders, giveaways) is stored in PostgreSQL and survives restarts.
- Sharding is not planned; if a very large host needs it, it will be a new decision.
- Other projects run this code with their own secrets, so contributions are reviewed as untrusted code and a published
  version is never replaced.
- Open points: the thin SQL layer (T-27) and whether prebuilt images are published.
