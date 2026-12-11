# Project structure

Status: follows the [contracts](contracts/README.md), approved by the maintainers on 2026-12-08. The workspace and every folder below exist as a
scaffold: typed entry points without runtime code, which arrives with the runtime base, the module system and the panel. Stack and reasons: [ADR-0001](adr/0001-architecture-and-stack.md).

## Layout

```
EmpireBot-Open/
  AGENTS.md  CLAUDE.md  README.md  CONTRIBUTING.md  SECURITY.md  CHANGELOG.md  LICENSE
  .claude/settings.json        project Claude Code plugins
  .editorconfig  .gitattributes  .gitignore  .env.example
  package.json  pnpm-workspace.yaml  pnpm-lock.yaml
  tsconfig*.json  eslint.config.js  vitest.config.ts
  tools/boundaries/            lint rule for the dependency graph; manifest, pnpm settings and lockfile checks
  .github/                     CI and publish workflows, release checks, CODEOWNERS, Dependabot
  Dockerfile  .dockerignore    one image for the three processes
  compose.yaml                 self-hosting on one machine
  secrets/                     local secret files (ignored)
  docs/
    features.md  business-rules.md  plan.md  project-structure.md
    adr/                       architecture decision records
    contracts/                 contracts written before the code of High-risk areas
  apps/                        thin entry points, not published
    bot/                       Discord gateway process
    web/                       staff panel process
    migrate/                   one-shot database migration step
  packages/                    published as @empirecommunity/bot-<folder>
    contracts/                 schemas and types shared by every package
    i18n/                      pt-BR and en catalogs
    db/                        PostgreSQL schema, queries and migrations
    core/                      config, module system, permissions, audit, "my data", queues
    domain/                    services used by more than one module
    modules/                   one folder per feature module (today only "sample", a placeholder)
    gateway/                   Discord gateway, interaction router, command deploy
    web/                       panel server: login, sessions, API
    panel/                     panel user interface
  worktrees/                   git worktrees (ignored)
```

## What each part does

| Part | Responsibility |
|---|---|
| `apps/bot` | Calls `createBotApp` with the list of modules. |
| `apps/web` | Calls `createWebApp` with the list of modules and panel pages. |
| `apps/migrate` | Runs the migration runner of `packages/db` before the other processes start. |
| `packages/contracts` | Zod schemas and types: manifest, actions, panel API, capabilities. No I/O. |
| `packages/i18n` | Message catalogs and the lookup helper. |
| `packages/db` | Schema, queries, migrations and runner. The only shared package that talks SQL. |
| `packages/core` | Configuration and secrets, logging, health, module registry, per-server enable/disable, permission checks, audit, "my data", queues. |
| `packages/domain` | Ledger, cases, temporary actions, members: services used by more than one module. |
| `packages/modules` | `moderation`, `automod`, `logs`, `levels`, `economy`, `events`, and so on. Each declares commands, events, jobs, settings, tables and member-data hooks. |
| `packages/gateway` | Starts the gateway, loads modules, routes interactions, deploys commands, executes action requests. |
| `packages/web` | Discord login, sessions, CSRF protection and panel API. |
| `packages/panel` | Panel user interface and shared pages. |

A module never imports another module. Shared services move to `packages/domain`. The allowed dependencies between
packages are in the [packages contract](contracts/packages.md); projects that build on these packages add their own
modules and hosts without changing this repository.

## Conventions

- **File size:** about 800 lines at most per source file; functions under about 50 lines; split by feature, not by type.
- **Tests:** next to the code (`*.test.ts`, Vitest). Test what matters: permissions, money-like logic (coin ledger), personal data,
  persistence and migrations, pure rules, and one regression test per real bug. No snapshot or mass-characterization tests.
- **Migrations:** only through `packages/db`, forward-only, reviewed as High risk. Never edit a migration that has been released.
- **Packages:** one version for all, a changelog per package, published only by the publish workflow from a protected
  tag ([packages contract](contracts/packages.md)).
- **i18n:** every user-facing string is a key in both catalogs with the same keys. No inline strings.
- **Data:** every stored personal field has a purpose, retention and deletion path, and joins the "my data" export and delete.
- **Config:** host settings come from environment variables (`.env.example` lists them); secrets are read from files
  (preferred) or variables ([runtime contract](contracts/runtime.md)); per-server settings live in PostgreSQL.
- **Commits and branches:** see [AGENTS.md](../AGENTS.md).

## Claude Code plugins

Listed in `.claude/settings.json` under `enabledPlugins`:

| Plugin | Why |
|---|---|
| `discord-dev@discord-development-plugin-cc` | Required for every agent: Discord docs, changelog, skills (rules R1 to R19) and reviewer. Marketplace in `extraKnownMarketplaces` |
| `impeccable@impeccable` | Design direction and review for the staff web panel. Visual decisions go through it. |
