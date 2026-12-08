# Plan and roadmap

Status: **approved** on 2026-12-07 by the maintainers. Feature ids (`F-nnn`) are from
[features.md](features.md). Phase and task numbers follow the maintainers' overall roadmap, so some numbers are missing
here: those phases or tasks are not part of this project.

## How the work is organized

- **Packages.** The shared code is published as packages on npm (scope `@empirecommunity`, trusted publishing with provenance), so other projects can depend on it and
  add their own modules through the module API. Every package is GPL-3.0 and every dependency is GPL-3.0-compatible.
- **Gates.** Every High-risk area (see [AGENTS.md](../AGENTS.md)) gets a short contract and a threat model **before its
  code**. Contracts live in `docs/contracts/`; threat models are kept out of public text.
- **Reviews.** High-risk work gets one review each for architecture, tests and security on the final commit, plus a
  code review; flows that touch authentication, personal data or the virtual coin also get end-to-end tests and 80%
  coverage of changed code.
- **Discord.** Every agent uses the `discord-dev` plugin (see AGENTS.md); development happens only on a development
  application and a private test server.

## Phases

| Phase | Goal | Features | Depends on | Done when |
|---|---|---|---|---|
| **F0 base** | Workspace and packages, config and secrets, database and migrations, job queue, gateway and interaction router, module system, permissions, languages, "my data", setup in Discord, minimal staff web panel with Discord login | F-009, F-117, F-119, F-120, F-121 (minimal), F-123, F-124 | Contracts and threat models of F0 | A sample module is enabled per server, answers in pt-BR and en, respects permissions and cooldowns, exports and deletes its data; staff log in to the panel; CI green; first packages published |
| **F1 staff** | Moderation, automod, logs, joining and roles | F-001 to F-007, F-012 to F-019, F-029 to F-031, F-033 to F-035 | F0 | Each feature tested end to end on a test server; reviews done |
| **F2 community** | Levels, messages and social alerts | F-037 to F-040, F-043, F-060, F-061, F-064, F-065, F-073 to F-076 | F1 | Levels can be imported from a file; alerts work for the providers allowed by their terms |
| **F5 forms** | Ban appeals and applications on a shared form engine | F-011, F-032 | F1 | Forms validated and reviewed in a staff channel |
| **F7 economy and fun** | Virtual coin, shop, events, engagement and mini-games | F-041, F-042, F-044 to F-049, F-051 to F-059, F-062, F-063, F-066 to F-068, F-071, F-096 to F-104, F-113 | F1; coin ledger contract | Coin ledger transactional and audited; odds shown and a daily bet limit on gambling games (virtual coin only) |
| **F8 extras** | The remaining features | F-008, F-036, F-077, F-115, F-118 | per feature | AI chat (F-115) uses the host's own provider and key; other features per their risk |

## Tasks

| Ref | Task | Risk | Deliverable |
|---|---|---|---|
| T-20 | Align ADR-0001 and project-structure with the packages decision and the full intents list | Medium | Doc PR |
| T-21 | Contract: packages, versioning, publication, composition of modules and process hosts | High | `docs/contracts/packages.md` |
| T-22 | Contracts: module, staff permissions, data and "my data", jobs and Discord actions, panel API and session | High | `docs/contracts/` |
| T-25 | Scaffold: pnpm workspace, TypeScript strict, lint with module boundaries, Vitest, CI (pinned actions, frozen lockfile, i18n key parity, secret scan), Dockerfile and Compose (`bot`, `web`, `postgres`, `migrate`), publish workflow | High | Repository that builds, tests and starts empty |
| T-27 | Runtime base: config, secrets from files, logging with redaction, health, migrations, job queue, gateway, interaction router, command deploy | High | `core`, `db`, `contracts` packages |
| T-28 | Module system, permissions and cooldowns, block from bot, i18n with grammatical gender, "my data", setup in Discord, setup assistant | High | `core`, `i18n`, `domain` packages and a sample module |
| T-29 | Minimal staff web panel | High | `apps/web` |
| T-31 | Contract: message pipeline (what is read, what is stored, for how long) | High | `docs/contracts/messages.md` |
| T-32 to T-35 | F1 modules: moderation and cases, automod, logs (message log default 7 days, configurable), joining and roles | High | Modules |
| T-37 to T-39 | F2: social alerts (provider adapters, signed webhooks), levels and import, messages and custom commands | High / Medium | Modules |
| T-56 | Form engine, ban appeals, applications | High | Modules |
| T-61 to T-64 | F7: coin ledger contract, economy, engagement and events, fun | High / Medium | Modules |
| T-68, T-69 | F8: AI chat with the host's key, remaining features | High / Medium | Modules |

## Order

F0 first (contracts, then scaffold, runtime and module system; the panel runs in parallel with F1). Then F1, then F2,
F5 and F7, then F8.

## Data sources

Features that read external services use only sources whose terms allow it; each host supplies its own keys. Sources
known today to be paid or restricted (for example some social networks, stock prices and game stats) are optional
adapters that a host turns on with its own account.
