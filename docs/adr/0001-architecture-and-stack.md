# ADR-0001: Architecture and stack of EmpireBot-Open

- Status: **Accepted** for the stack (decisions 1 to 5); **Proposed** for the monorepo layout and self-hosting (decisions 6
  and 7), to be confirmed in the development plan.
- Date: 2026-12-05. Author: maintainers (EmpireCommunity).
- Specs: [features](../features.md), [business rules](../business-rules.md), [project structure](../project-structure.md).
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
6. **Module system** (proposed layout below). A module is a self-contained folder that declares its commands, events,
   jobs, settings schema, database tables (via migrations) and its part in "my data" export and delete. The core loads
   modules and checks per server whether each is enabled, and checks permissions per command, role and channel. A module
   never imports another module; shared code goes to `packages/core`.
7. **i18n** with two catalogs, pt-BR and en, with the same keys, stored in `packages/i18n`. Language is per server with a
   per-member override. No user-facing string is written inline in code.
8. **Proposed monorepo layout** (pnpm workspaces):

   | Path | Role |
   |---|---|
   | `apps/bot` | Discord gateway process |
   | `apps/web` | staff panel and HTTP API |
   | `packages/core` | module system, permissions, config, shared utilities |
   | `packages/db` | PostgreSQL schema and migrations |
   | `packages/modules` | one folder per feature module (moderation, automod, logs, levels, economy, ...) |
   | `packages/i18n` | pt-BR and en message catalogs |

9. **Self-hosting with Docker Compose** (proposed): one `compose.yaml` with `bot`, `web` and `postgres`, configured by an
   `.env` file created from `.env.example`. Images are built from the repository; publishing prebuilt images is a later,
   separate decision. A host that prefers no containers can run the two Node processes and PostgreSQL by hand.

## Alternatives considered

| Option | Why not |
|---|---|
| Python (discord.py) | Mixed stack with the web panel; the team already works in TypeScript. |
| SQLite | Simpler, but weaker for concurrent writes from bot and web and for balance integrity at scale; PostgreSQL is easy enough with Compose. |
| Redis for cache and jobs | Extra service for every host; PostgreSQL and process memory are enough for the planned load. |
| One process for bot and web | A web panel crash or deploy would drop the gateway connection. Two processes keep them independent. |

## Consequences

- Hosts need Node 24 LTS (or Docker) and PostgreSQL.
- Two processes share one database, so migrations are owned by `packages/db` and run before either starts.
- Modules stay independent, so a server can run only what it needs, and contributors can add a module without touching others.
- Scheduled work (expiring bans and roles, reminders, giveaways) is stored in PostgreSQL and survives restarts.
- Sharding is not planned; if a very large host needs it, it will be a new decision.
- Open points for the development plan: exact Compose files, web framework for `apps/web`, migration tool, test runner,
  and whether prebuilt images are published.
