# Project structure

Status: **proposed**, to be confirmed in the development plan. Today the repository has only docs and project files; the
folders marked "planned" do not exist yet. Stack and reasons: [ADR-0001](adr/0001-architecture-and-stack.md).

## Layout

```
EmpireBot-Open/
  AGENTS.md  CLAUDE.md  README.md  CONTRIBUTING.md  SECURITY.md  CHANGELOG.md  LICENSE
  .claude/settings.json        project Claude Code plugins
  .editorconfig  .gitattributes  .gitignore
  docs/
    features.md  business-rules.md  project-structure.md
    adr/                       architecture decision records
  apps/                        planned
    bot/                       Discord gateway process
    web/                       staff panel and HTTP API
  packages/                    planned
    core/                      module system, permissions, config, shared utilities
    db/                        PostgreSQL schema and migrations
    modules/                   one folder per feature module
    i18n/                      pt-BR and en catalogs
  worktrees/                   git worktrees (ignored)
```

## What each part does

| Part | Responsibility |
|---|---|
| `apps/bot` | Starts the gateway, loads enabled modules, registers slash commands, runs scheduled jobs. |
| `apps/web` | Staff panel and API. Discord login, panel-manager check, per-server settings and views. |
| `packages/core` | Module contract, per-server enable/disable, permission checks per command, role and channel, config loading. |
| `packages/db` | Schema, migrations, typed queries. The only package that talks SQL. |
| `packages/modules` | `moderation`, `automod`, `logs`, `levels`, `economy`, `events`, and so on. Each declares commands, events, jobs, settings, tables and member-data hooks. |
| `packages/i18n` | Message catalogs and the lookup helper. |

A module never imports another module. Shared code moves to `packages/core`.

## Conventions

- **File size:** about 800 lines at most per source file; functions under about 50 lines; split by feature, not by type.
- **Tests:** next to the code (`*.test.ts`). Test what matters: permissions, money-like logic (coin ledger), personal data,
  persistence and migrations, pure rules, and one regression test per real bug. No snapshot or mass-characterization tests.
- **Migrations:** only through `packages/db`, forward-only, reviewed as High risk. Never edit a migration that has been released.
- **i18n:** every user-facing string is a key in both catalogs with the same keys. No inline strings.
- **Data:** every stored personal field has a purpose, retention and deletion path, and joins the "my data" export and delete.
- **Config:** secrets and host settings come from environment variables (`.env.example` lists them); per-server settings
  live in PostgreSQL.
- **Commits and branches:** see [AGENTS.md](../AGENTS.md).

## Claude Code plugins

Listed in `.claude/settings.json` under `enabledPlugins`:

| Plugin | Why |
|---|---|
| `discord-dev@discord-development-plugin-cc` | Required for every agent: Discord docs, changelog, skills (rules R1 to R19) and reviewer. Marketplace in `extraKnownMarketplaces` |
| `impeccable@impeccable` | Design direction and review for the staff web panel. Visual decisions go through it. |
