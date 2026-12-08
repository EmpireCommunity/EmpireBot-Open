# Contract: packages, publication and composition (T-21)

Status: **proposed**, pending threat model (T-23) and maintainer OK. Risk: High (supply chain).
Decisions: OD-19 (shared code ships as packages), OD-28 and OD-30 (registry; standing OK to publish from a protected
tag), OD-29 (plan and supply chain controls), OD-6 (stack), OD-7 (two languages).

**One open point: the registry ([O-1](#open-point-o-1-the-registry)).** Everything else here holds for either choice,
and "the registry" means whichever is chosen.

## 1. Packages

Scope `@empirecommunity`. All GPL-3.0, ES modules, built output only.

| Package | Holds | May depend on (own packages) |
|---|---|---|
| `bot-contracts` | Zod schemas and types: module manifest, actions, panel API, capabilities. No I/O | none |
| `bot-i18n` | pt-BR and en catalogs, lookup | contracts |
| `bot-db` | the only shared SQL: queries, migrations, migration runner | contracts |
| `bot-core` | config, secrets, logging, health, module registry, permissions, audit, "my data", queues | contracts, i18n, db |
| `bot-domain` | services used by more than one module (ledger, cases, temporary actions, members) | the above |
| `bot-modules` | shared feature modules, one folder each, separate `manifest`, `bot` and `web` subpath exports | the above |
| `bot-gateway` | `createBotApp`: gateway, interaction router, command deploy, action executor | the above |
| `bot-web` | `createWebApp`: OAuth, sessions, CSRF, panel API | contracts, i18n, db, core, domain, module web parts |
| `bot-panel` | panel UI shell and shared pages | contracts, i18n |

`apps/bot` and `apps/web` are thin entry points, **not published**. A module never imports another module (lint rule).
`discord.js`, `zod`, `fastify`, `pg-boss` and `react` are peer dependencies: one copy per process.

## 2. Versioning and changelog

- **One version for all packages** (lockstep), SemVer; `0.x` until F0 is done, where a minor may break.
- Each package has its own `CHANGELOG.md`. Proposed tool: Changesets in fixed mode (license and maintenance checked at
  T-25). A change to a package adds a change file; a "version" pull request writes versions and changelogs.
- Breaking: an exported type or function, the module contract, an action schema, a setting schema without automatic
  upgrade, a removed i18n key, or a migration that changes a table downstream code may reference.
- A published version is never reused or replaced. A bad release gets a new version and a deprecation note.

## 3. Publication

One workflow, `publish.yml`, triggered **only** by a `v*` tag. A tag ruleset restricts creating, moving and deleting
`v*` tags to administrators. No approval per release (OD-30).

| Step | Rule |
|---|---|
| Guards | only in `EmpireCommunity/EmpireBot-Open`; the tag commit is on `main`; tag equals package versions |
| Build job (read-only) | frozen lockfile, dependency scripts blocked, lint, typecheck, tests, `pnpm pack`; no cache restored |
| Content check | each tarball matches a `files` allow list (`dist`, migrations, locales, LICENSE, README, CHANGELOG); no install scripts |
| Publish job | environment `release` limited to `v*` tags; installs and runs no repository code; publishes the packed tarballs |
| Credential | short-lived and issued to this run; no long-lived registry token stored anywhere |
| Provenance | build provenance for every tarball, verifiable by a consumer |
| Target | `publishConfig.registry` fixed in every package |
| Partial failure | a re-run skips versions already published with the same content and fails on a different one |

CI fails if any other workflow asks for `packages: write` or `id-token: write`. Pull requests run `pack` and the content
check as a dry run.

**Contributions are untrusted code:** code owner review required (`CODEOWNERS`), no auto-merge, fork CI runs on
`pull_request` with a read-only token and no secrets, never `pull_request_target` with the pull request checked out,
all actions pinned by commit SHA.

## 4. Consuming the packages

| Topic | Rule |
|---|---|
| pnpm | exact version in `packageManager`, at least 11.5.3 (older versions expand variables from a committed `.npmrc`) |
| Registry mapping | at most one committed `.npmrc` line mapping the scope; no token and no `${VAR}` in any committed file |
| Token, if the registry needs one | user-level or CI configuration only; in image builds only through a BuildKit secret mount, never `ARG`, `ENV` or a layer |
| Versions | exact, all at the same version, one `catalog:` entry each; lockfile committed, `--frozen-lockfile` |
| Scripts | `strictDepBuilds` on; `allowBuilds` lists reviewed packages; none of ours needs a build script |
| Release age | pnpm holds new versions for 24 h by default; list these packages in `minimumReleaseAgeExclude` |
| Provenance | CI fetches each tarball, matches its hash to the lockfile and verifies provenance from `publish.yml` |
| Updates | a pull request reviewed as High **with the package diff**; never automatic |
| No patching | no `patchedDependencies`, `overrides` or aliases for these packages; fix them upstream |

**Local development:** build here, then `pnpm link <package dir>` in the consuming project. pnpm writes the link into
`package.json` and `pnpm-workspace.yaml`: never commit it. CI fails on `link:` or `file:` for this scope in manifests
or lockfile. A linked package resolves its own dependencies, so check peer warnings.

## 5. Composition and module hosts

```ts
createBotApp({ modules, catalogs, migrations, config })
createWebApp({ modules, catalogs, pages, config })
```

A **host** is a process that loads module parts. Shipped: `bot` and `web`. A downstream project may define more (for
example `games`) on `bot-contracts`, `bot-i18n`, `bot-db` and `bot-core`, without gateway, web or feature modules.
Composition is an explicit list: no folder scanning, no loading by a name taken from data. Downstream module ids, i18n
namespaces, capabilities, action types and migration series start with `x-`; shared ones never do.

## 6. Migrations across packages

- A series is `{ name, directory }`. Shared series `shared` lives in `bot-db`; downstream adds its own.
- Files `NNNN_name.sql`, forward-only, recorded as `(series, number, checksum)`. A changed applied file stops the run.
- A file may declare `-- requires: shared/00NN`; the runner interleaves series (never "all shared first").
- One advisory lock, one transaction per file, migrator role only ([runtime.md](runtime.md)).
- Downstream tables may reference shared tables, never the reverse. Consumers test an empty database and an upgrade.

## 7. i18n namespaces

One namespace per module (its id) plus `core`, `errors`, `panel`. Shared files in `bot-i18n/locales/{pt-BR,en}/`;
downstream passes its catalogs to the app factory. A duplicate namespace stops the boot. No downstream override of
shared keys in v1. CI checks key parity in every catalog tree.

## 8. Guard: this repository stays self-contained

CI fails when: an `@empirecommunity/*` dependency is not a workspace package (`workspace:` protocol); a dependency uses
`git:`, `file:`, `link:` or a URL; an import leaves its package by relative path; a boundary of section 1 is broken; a
tarball holds a file outside the allow list; the secret scan finds anything. It must build, test and start alone.

## 9. Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| PK-1 | Community pull requests into code that other projects run with their secrets |
| PK-2 | Publish workflow, its credential, tag creation and provenance |
| PK-3 | Dependency resolution: registry mapping, versions, scripts, release age, links, patches |
| PK-4 | A registry token in development, CI and image builds (only if O-1 needs one) |
| PK-5 | Migrations delivered by a package and run with schema rights |

## 10. Test plan (risk paths)

- Publish dry run: guards reject a wrong tag, a tag off `main`, a version mismatch and an extra file in a tarball.
- Migration runner: empty database, upgrade, `requires` interleaving, changed checksum refused, two runners at once.
- Boot refuses a duplicate module id or namespace and a downstream id without `x-`.
- Consumer CI fails on a committed link, a patched package and a failed provenance check.

## Open point O-1: the registry

Recorded decision: GitHub Packages (OD-28, OD-30). New facts (checked 2026-12-08) reopen it. **Recommendation: npmjs.com
with trusted publishing. Waiting for the maintainer; the publish workflow is not written before the answer.**

| Criterion | GitHub Packages | npmjs.com, trusted publishing |
|---|---|---|
| Installing a public package | needs a personal access token (classic) with `read:packages`; no anonymous install | anonymous |
| Publish credential | the workflow's job token | OIDC, bound to repository, workflow and environment |
| Reusing a deleted version | not documented as impossible | never |
| Provenance | build attestation checked with `gh attestation verify` | npm provenance, checked with `npm audit signatures` |
| Consumer setup | scope line and a token kept outside the repository | none |
| First publish | by the workflow | one manual publish before the trusted publisher can be set |

Not verified yet, before T-25: who owns the `@empirecommunity` scope on the chosen registry; the provenance flow end to
end on a throwaway release.
