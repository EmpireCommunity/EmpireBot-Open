# AGENTS.md

Rules for any human or agent working in this repository. Status: early development, no features
for members yet; what works today is in the [README](README.md#status) and the [changelog](CHANGELOG.md). Product docs:
[features](docs/features.md), [business rules](docs/business-rules.md), architecture decision
[ADR-0001](docs/adr/0001-architecture-and-stack.md), [project structure](docs/project-structure.md),
[contracts](docs/contracts/README.md) and [plan](docs/plan.md).

EmpireBot-Open is public (GPL-3.0) and generic: it must read as a standalone project that anyone can host. Do not put
deployment details of any particular community in this repository (hostnames, IPs, internal paths, staff names).

## Git and worktrees

- The repository root stays on `main`. **Never write there**: no edits, no commits, no checkouts.
- Work in a worktree created from the root, one per branch:
  `git worktree add worktrees/<type>-<name> -b <type>/<name> <base>`.
  The `worktrees/` folder is ignored by git.
- Branch names are `type/short-name`. Commits follow Conventional Commits
  (`feat fix docs style refactor perf test build ci chore revert`, optional scope).
- Never push to `main`, never force-push, never rewrite shared history. Changes reach `main` only through pull requests.
  Pushing, opening PRs and merging need the maintainer's OK; releases, GitHub settings and anything touching
  credentials need explicit OK each time, except the publication of this project's packages through the publish
  workflow from a protected tag, which has a standing OK.
- Run `gitleaks git --pre-commit --staged --redact` before every commit.
- **`.maestri/` is never committed.** It holds agent workspace data and is in `.gitignore`.

## Secrets

- **Never a real credential in this repository**: no Discord bot token, client secret, OAuth secret, API key (AI
  provider, social networks), database password or session secret, in code, docs, tests, fixtures, comments, issues
  or PRs. Use `.env.example` with placeholders; real values live in the host's environment or secret store.
- The bot fails to start with a clear message when a required secret is missing.
- An exposed secret blocks everything: rotate it first.

## Data protection

- Data minimization: store only what a feature strictly needs. Do not store message content unless a feature requires
  it (for example the message log) and make that retention configurable.
- **No personal data in logs**: no message content, usernames, e-mail or IP addresses. Log opaque ids (snowflakes,
  internal ids) and event types only.
- Every stored personal field has a purpose, a retention period and a deletion path, written down in
  [business-rules.md](docs/business-rules.md).
- Members can see, export and delete their own data (F-123). Every new module that stores member data must plug into
  that export and delete flow.
- When a member leaves a server or the bot is removed from it, the data is deleted or anonymized on the schedule the
  business rules define.

## Risk map (task level follows the riskiest file touched)

| Level | Paths and changes |
|---|---|
| **High** | Authentication and sessions of the web panel; permissions, role checks and staff powers (moderation actions, role grants, bulk actions); secrets and tokens; personal data (storage, schemas, export, deletion, logs); virtual coin balances and transfers; data migrations and deletions; external input the bot executes or publishes (custom commands, embeds, automations, mass mentions, links, webhooks); deploy, CI and supply chain (`.github/`, Dockerfile, Compose files, dependency manifests and lockfiles, repository settings). |
| **Medium** | Bug fixes and behavior changes outside the High surfaces: leveling rules, giveaways, polls, scheduled messages, social alerts, fun modules. |
| **Low** | Docs without data-handling claims, copy, translations, styling, assets, version bumps. |

High risk needs a short contract, a threat model on the sensitive surface (kept out of public text), tests on the
risky paths, and one review each (architecture, tests, security) on the final commit. When in doubt, treat the change as
High and tell the maintainer.

## Stack

Decided in [ADR-0001](docs/adr/0001-architecture-and-stack.md): TypeScript (strict) on Node 24 LTS, discord.js 14,
PostgreSQL, pnpm. Two processes: bot and web. Shared code is published as packages that other projects depend on, so a
breaking change follows the versioning rules of the [packages contract](docs/contracts/packages.md).

Run these for what you changed: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm i18n:check`.

- pnpm only, in the version pinned in `packageManager`; commit `pnpm-lock.yaml`; install with the frozen lockfile in CI.
- Dependency build scripts stay blocked: a package goes into `allowBuilds` only after review. No install or lifecycle
  scripts of our own. The 24 h release age is not waived here.
- TypeScript `strict` on, no `any` without a comment explaining why: the only way is
  `// eslint-disable-next-line @typescript-eslint/no-explicit-any -- reason`, and lint refuses a directive without one.
- TypeScript stays on 6.0.x while typescript-eslint does not support anything newer.
- Package boundaries are enforced by `pnpm lint` and cannot be switched off by a comment. The graph is in
  `tools/boundaries/graph.js` and changes only together with the [packages contract](docs/contracts/packages.md).
  In `apps/` and `packages/` code is loaded by `import` only: no `require`, `import.meta.resolve`, `node:module`,
  `node:vm`, `node:worker_threads` or `node:child_process`.
- `pnpm lint` also refuses overrides, patches, pnpmfiles, local or URL sources and any `pnpm-workspace.yaml` setting
  outside the reviewed list in `tools/boundaries/check-pnpm.js`.
- Database changes are migrations, never manual edits. Migrations are reviewed as High risk.
- Source files stay under about 800 lines; tests live next to the code they cover.

## Dependencies

- **Every dependency must be GPL-3.0-compatible** (MIT, BSD, ISC, Apache-2.0, LGPL, GPL-3.0 and similar are fine;
  proprietary, source-available or GPL-incompatible licenses are not). Check the license of the package and of its
  transitive dependencies.
- Check maintenance before adding: recent releases, open security advisories, number of maintainers.
- Prefer a small number of well-known packages over many tiny ones.
- Code copied from another project needs a license that allows it here, with the origin and license recorded in
  the pull request.

## Internationalization

- Every user-facing string lives in the message catalogs of `packages/i18n`, never inline in code.
- There are two catalogs, **pt-BR and en, with exactly the same keys**. A string added to one is added to the other in the
  same pull request; `pnpm i18n:check` checks key parity.
- The language is per server, with a per-member override. Commands, docs for members and web panel texts follow it.

## Discord platform rules

- Behavior of Discord's API, gateway intents, permissions, rate limits and component limits must be checked in the official
  documentation (or Context7 for discord.js) before assuming it from memory. Cite the page in the pull request when it
  decides a design.
- Ask for the minimum gateway intents and permissions; privileged intents only for the modules that need them. Only
  `bot` holds the bot token.

## Claude Code plugins

Project plugins are listed in `.claude/settings.json` (`enabledPlugins`; the marketplace is in
`extraKnownMarketplaces`):

- **`discord-dev@discord-development-plugin-cc`: required for every agent working here.** Its development rules
  R1 to R19 (skill `discord-app-architecture`) are project rules next to this file; a recorded maintainer decision
  wins on a conflict, and the conflict is written down in the decisions. Check Discord behavior with the plugin
  (`/discord-dev:docs`, `/discord-dev:changelog`) before memory, and run `/discord-dev:review` before delivering
  Discord code. Its bot token and test server options point only at a development application and a private test
  server, set by the maintainer; agents never ask for, read, print or write a token. Report plugin errors or gaps to
  the maintainers instead of working around them.
- `impeccable@impeccable` for the design of the staff web panel. Frontend visual decisions go through it.
