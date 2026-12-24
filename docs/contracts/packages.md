# Contract: packages, publication and composition (T-21)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code. Risk: High (supply chain).
Decisions: OD-19 (shared code ships as packages), OD-30 (standing OK to publish from a protected tag), OD-32
(**npmjs.com**, trusted publishing), OD-38 (release age), OD-39 (required review, tags), OD-40 (license, no local
patching), OD-29 (plan and supply chain controls), OD-6 (stack), OD-7 (two languages), OD-53 (module subpaths made
explicit; Changesets and package changelogs before the first publication).

Sections changed for the module system are **proposed** until the maintainers approve them ([README](README.md)).

**Registry: npmjs.com**, scope `@empirecommunity`, public packages. Installing them needs no account and no token.

## 1. Packages

Scope `@empirecommunity`. All `GPL-3.0-only`, ES modules, built output only.

| Package | Holds | May depend on (own packages) |
|---|---|---|
| `bot-contracts` | Zod schemas and types: module manifest, actions, panel API, capabilities. No I/O | none |
| `bot-i18n` | pt-BR and en catalogs, lookup | contracts |
| `bot-db` | the only shared SQL: queries, migrations, migration runner | contracts |
| `bot-core` | config, secrets, logging, health, module registry, permissions, audit, "my data", queues | contracts, i18n, db |
| `bot-domain` | services used by more than one module (ledger, cases, temporary actions, members) | the above |
| `bot-modules` | shared feature modules, one folder each; subpath exports `./<id>` (manifest), `./<id>/bot` and `./<id>/web` | the above |
| `bot-gateway` | `createBotApp`: gateway, interaction router, command deploy, action executor | contracts, i18n, db, core, domain, module manifests and bot parts |
| `bot-web` | `createWebApp`: OAuth, sessions, CSRF, panel API | contracts, i18n, db, core, domain, module manifests and web parts |
| `bot-panel` | panel UI shell and shared pages | contracts, i18n |

`apps/bot`, `apps/web` and `apps/migrate` are thin entry points, **not published**. A module never imports another
module (lint rule). An app loads only the manifest and its own part of a module (`apps/bot`: `bot`; `apps/web`: `web`);
`apps/migrate`, and any app not listed here, loads manifests only.
`discord.js`, `zod`, `fastify`, `pg-boss` and `react` are peer dependencies: one copy per process. A package does not
repeat a peer in its `devDependencies`, or a production install leaves it out. Every app that runs declares the exact
version, the lockfile holds one version of each, and CI starts the processes from the production image.

## 2. Versioning and changelog

- **One version for all packages** (lockstep), SemVer; `0.x` until F0 is done, where a minor may break.
- Each package has its own `CHANGELOG.md`, written with Changesets in fixed mode. Both are **deferred** to their own
  pull request **before the first publication**; license and maintenance of the tool, transitive dependencies included,
  are checked then. From then on a change to a package adds a change file, and a "version" pull request writes versions
  and changelogs.
- Breaking: an exported type or function, the module contract, an action schema, a setting schema without automatic
  upgrade, a removed i18n key, or a migration that changes a table downstream code may reference.
- A published version is never reused or replaced. A bad release gets a new version and a deprecation note.

## 3. Publication

One workflow, `publish.yml`, triggered **only** by a `v*` tag. A tag ruleset lets **only the project owner** create,
move or delete `v*` tags. No approval per release (OD-30).

| Step | Rule |
|---|---|
| Guards | only in `EmpireCommunity/EmpireBot-Open`; the tag commit is on `main`; tag equals package versions |
| Build job (read-only) | frozen lockfile, dependency scripts blocked, lint, typecheck, tests, `pnpm pack`; no cache restored |
| Content check | each tarball matches a `files` allow list (`dist`, migrations, locales, LICENSE, README, CHANGELOG); no install scripts |
| Publish job | environment `release` limited to `v*` tags; installs and runs no repository code; publishes the packed tarballs |
| Credential | npm trusted publishing (OIDC), bound to this repository, `publish.yml` and the environment `release`; no registry token stored anywhere |
| Provenance | npm provenance for every tarball, verifiable by a consumer |
| Target | `publishConfig.registry` fixed to `https://registry.npmjs.org/`, `access: public` in every package |
| Partial failure | a re-run skips versions already published with the same content and fails on a different one |

CI fails if any other workflow asks for `packages: write` or `id-token: write`. Pull requests run `pack` and the content
check as a dry run.

**First publication of a package:** npm only accepts a trusted publisher for an existing package, so the owner publishes
a placeholder once by hand with two-factor, configures the trusted publisher, revokes any token used and sets the package
to "require two-factor authentication and disallow tokens". The placeholder has no provenance and is never consumed.

**Contributions are untrusted code:** an approved code owner review is required before merging (only the project owner
can bypass it); `CODEOWNERS` covers at least `.github/`, migrations, every `package.json`, the lockfile and
`pnpm-workspace.yaml`; no auto-merge; workflow runs of **every outside collaborator** wait for approval; fork CI runs on
`pull_request` with a read-only token and no secrets, never `pull_request_target` with the pull request checked out; all
actions pinned by commit SHA, base images by digest; secret scan on every pull request.

## 4. Consuming the packages

| Topic | Rule |
|---|---|
| pnpm | exact version in `packageManager`, at least 11.5.3 (older versions expand variables from a committed `.npmrc`) |
| Registry | the default public registry; no token, registry override or `${VAR}` for this scope in any committed file or image |
| Versions | exact, all at the same version, one `catalog:` entry each; lockfile committed, `--frozen-lockfile` |
| Scripts | `strictDepBuilds` on; `allowBuilds` lists reviewed packages; none of ours needs a build script |
| Release age | pnpm holds new versions for 24 h by default. A consumer that waives it does so **only** with `minimumReleaseAgeExclude: ['@empirecommunity/*']`, and only together with the two rows below |
| Provenance | CI verifies every package of this scope and fails unless the provenance is valid and states **repository** `EmpireCommunity/EmpireBot-Open`, **workflow** `.github/workflows/publish.yml` and **ref** `refs/tags/v<that version>`, for the tarball whose hash is in the lockfile. Missing provenance fails |
| Updates | a pull request reviewed as High **with the package diff**; never automatic |
| No patching | no `patchedDependencies`, `overrides` or aliases for these packages; fix them upstream |

How the check runs: in a throwaway directory, install the exact versions with npm and scripts off, run
`npm audit signatures --json --include-attestations` (it verifies the signatures), then compare the repository, workflow,
ref and digest inside each verified statement. A valid signature alone is not enough. The statement's field names and the
whole flow are confirmed on a real release before the check is trusted (T-26).

**Local development:** build here, then `pnpm link <package dir>` in the consuming project. pnpm writes the link into
`package.json` and `pnpm-workspace.yaml`: never commit it. CI fails on `link:` or `file:` for this scope in manifests
or lockfile. A linked package resolves its own dependencies, so check peer warnings.

## 5. Composition and module hosts

```ts
createBotApp({ modules, translator, ports, logger, token, allowedGuildIds, mirror, services })
createWebApp({ modules, catalogs, pages, config })
```

Until the panel is built, `createWebApp` serves only the verification page and takes no `pages`
([its composition](panel.md#composition), proposed).

For the bot, every port and service is mandatory and has no default. It takes no migrations (`migrate` runs them), and the host
builds the `translator` from the catalog trees, its own downstream ones included.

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
downstream adds its catalog trees to the translator it gives the bot factory, and passes its catalogs to the web one.
A duplicate namespace stops the boot. No downstream override of shared keys in v1. CI checks key parity in every
catalog tree.

A key may have variants, as suffixes in this order: `<key>[_female|_male][_<plural category>]`. These suffixes are
reserved. Plural categories come from `Intl.PluralRules` (no library) and the parameter is `count`.

| Rule checked in CI | Detail |
|---|---|
| Parity | compared on the key without its suffixes |
| Plural | a plural key has, in each language, exactly that language's categories (`pt-BR`: `one`, `many`, `other`; `en`: `one`, `other`) and is plural in both |
| Gender | the form without a gender suffix is neutral and mandatory; gendered forms are optional per language |

Lookup: the member's gender form, then the neutral one. A reply uses the invoking member's gender unless the module
names another. The member's language is their own choice, else their Discord client language when it is one of ours,
else the server's. The gender a member can choose is feminine, masculine or none; none is the default and gets
the neutral form.

## 8. Guard: this repository stays self-contained

CI fails when: an `@empirecommunity/*` dependency is not a workspace package (`workspace:` protocol); a dependency uses
`git:`, `file:`, `link:` or a URL; an import leaves its package by relative path; a boundary of section 1 is broken; a
tarball holds a file outside the allow list; the secret scan finds anything. It must build, test and start alone.

## 8b. Coverage

CI runs the unit and integration tests together with coverage and fails below the thresholds. **Critical areas** (at
least 80% of lines and of branches): authorization and its queries, the web login, block and cooldown, the interaction router, role
mirror, member data (export, erase, purge), configuration and secrets, job data checks and migrations. The rest has a
global floor set to the measured value, which never goes down.

## 9. Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| PK-1 | Community pull requests into code that other projects run with their secrets |
| PK-2 | Publish workflow, its credential, tag creation and provenance |
| PK-3 | Dependency resolution: registry mapping, versions, scripts, release age, links, patches |
| PK-4 | Retired: with the public registry no consumer holds a registry token |
| PK-5 | Migrations delivered by a package and run with schema rights |

## 10. Test plan (risk paths)

- Publish dry run: guards reject a wrong tag, a tag off `main`, a version mismatch and an extra file in a tarball.
- Migration runner: empty database, upgrade, `requires` interleaving, changed checksum refused, two runners at once.
- Boot refuses a duplicate module id or namespace and a downstream id without `x-`.
- Consumer CI fails on a committed link, a patched package, missing provenance and provenance naming another
  repository, workflow or ref.

## Not verified yet

Before T-25: the `empirecommunity` organization on npmjs.com exists and belongs to the project (T-24); trusted
publishing and the provenance check end to end on a throwaway release.
