# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project will follow
[Semantic Versioning](https://semver.org/) once it has releases.

## [Unreleased]

### Added

- **Role panels** ([contract](docs/contracts/joining-roles.md#buttons-and-menus)). Staff with `roles.configure` set up to
  10 panels from `/roles settings`, each with up to 25 roles as buttons or a menu, optionally one at a time; members
  choose from the posted message or with `/roles pick`, and take a role off by choosing it again. A panel role takes no
  dangerous permission, capability or power, no permission that `@everyone` lacks, restricts nothing and is not the
  verification role, checked when saved and at each click. Members are offered what was posted; a role new to a panel, or
  a panel given another channel, asks of who saves what offering the role asks. A member can press a panel or
  verification button every 2 seconds and change at most 10 roles in 5 minutes. See the
  [README](README.md#join-roles-and-verification).

  For a host that builds its own app: give `createRoleSetup` a `postPanel` and a `deletePost` (`BotApp.deleteMessage`),
  and the role service's port `removeRole`; deploy the commands again. In a `RolePort` of your own,
  `timedOutUntil` is now `member`, which answers `{ roleIds, timedOutUntil }`, or null for who is not a member.
  `ButtonSpec` may carry `params` for its label, a component may declare `cooldownSeconds` (a `checkCooldown` of your own
  honours `fixed`), and `writeSettings` takes `offeredAgain`.

- **Automod** ([contract](docs/contracts/messages.md#automod)): a bait channel, floods and repeated messages, set up in
  `/automod settings`. The module and every rule start off. It deletes what a rule counted and, with `moderation` on,
  mutes or bans for a time through [punishment by a rule](docs/contracts/moderation.md#punishment-by-a-rule); staff,
  exempt roles and exempt channels are never acted on. It asks the `GuildMessages` intent, and `MessageContent` only
  with `MESSAGE_CONTENT_INTENT=true` (without it repeated messages are not detected). The bot's install needs **Manage
  Messages**, Moderate Members and Ban Members besides View Channel and Send Messages.

  For a host that builds its own app: `automodDataManifest` is now `automodManifest`, in the manifests of bot, web and
  migrate; compose `automodBotPart` with its services in the bot and deploy the commands again. `BotApp` gained
  `automod` and `serverLocale`, `authorizer.isStaff` takes the roles a message carries (and answers yes while the member
  mirror is not fresh), `StaffNotice` has two more shapes and `MessageAction` an optional `dropped`. Its composition
  gives the stage `staffNotices`, the setup `resumeRuleBans`, reads the settings at most every 30 s and calls `stop()`
  on shutdown. Turn the Message Content Intent on in the Developer Portal before `MESSAGE_CONTENT_INTENT=true`, or the
  bot cannot connect.

- **Welcome and farewell** ([contract](docs/contracts/joining-roles.md#welcome-text)). The `welcome` module is installed,
  off until a server turns it on: `/welcome settings` sets a channel and a text for each. Only the welcomed members can
  be pinged, no display name is ever sent, bots are skipped, masked links are refused and each channel gets at most one
  message in 10 s. Bot parts may declare `members.left`; a member whose rules screening was only now learned arrives as
  `learned`, not as a newcomer; `BotApp.postText` posts a staff text. A save that offers several roles reads the
  channels from Discord once. A modal may start with values, and a member arrival says whether it was found in the
  member list (`listed`). See the [README](README.md#welcome-and-farewell).

  For a host that builds its own app: add `welcomeManifest` to the manifests of bot, web and migrate, compose
  `welcomeBotPart` with its services in the bot, deploy the commands again, and give the bot View Channel and Send
  Messages in the channels chosen. A `MirrorStore` of your own reports `bot` in member writes and arrivals.

- **Join roles and verification** ([contract](docs/contracts/joining-roles.md)). The `roles` module is installed, off
  until a server turns it on: `/roles settings` (up to three join roles, a verification role, channel and minimum account
  age, a raid pause), and a button or `/roles verify` for members. Join roles wait for rules screening; a role staff
  removed is not given again. The bot's install needs **Manage Roles**, View Channel and Send Messages: see the
  [README](README.md#join-roles-and-verification). Migration 0011 adds `member.pending`. A bot part may handle member
  arrivals and role changes (`members`), a component handler is told the message it is on (`messageId`), `RolePort`
  reads a member's timeout, and `MirrorStore` member writes report new memberships.
- **The role check**, the first part of joining and roles ([contract](docs/contracts/joining-roles.md)). A role that a member gets without a staff member giving
  it may carry no dangerous or unknown permission and no capability; a staff member gives or takes no role that carries
  more than they have, or opens a channel they have less of. `/bot permissions` refuses a capability to a role that
  members get by themselves, and asks for a confirmation before members who already hold a role get one with it.
  Manifests take `settings.powerRoles` and `settings.selfRoles`; `createAuthorizer` takes `channels`, and without it
  only the owner orders a role change.
- **Punishment by a rule** ([contract](docs/contracts/moderation.md#punishment-by-a-rule)): the moderation service gives
  a mute or a temporary ban for a rule of the bot, with no staff author, and never to staff. A ban that a lift overtakes
  before its call is not made. `AUTOMOD_LIMIT` (default 10, 1 to 100) caps automatic bans, and mutes
  apart, in a server per `PUNISHMENT_WINDOW_MINUTES`; automatic bans that reach it stay stopped until somebody who may ban saves it again. A
  module may now name in `systemOrigins` a capability of another installed module, checked at boot. `ModerationCase`
  gained `rule`, `StaffNotice` is now one of several shapes, and `createAuthorizer` answers `isStaff`.
  `createMemberWindows` takes the window and forgets what is older, by a clock that is never set back.
- **The message pipeline**, the first part of automod and the message log ([contract](docs/contracts/messages.md)). No
  installed module handles messages yet, so nothing changes for a server: no new intent is asked and nothing is read.
  A bot part may now declare one message handler (`guard`, `record` or `consume`), with its manifest declaring
  `GuildMessages` (and `MessageContent` to be given text); the library's message cache is off; every queue is bounded,
  with a share per server, and what is
  dropped is counted in the log once a minute.
- **`MESSAGE_CONTENT_INTENT`** (default `false`): whether `bot` asks for the privileged Message Content Intent once an
  installed module needs it. `createBotApp` takes `messageContent`.
- **Storage of the message log** (migration 0010): its tables, the writer, export, erase and retention purge. No server
  can turn the log or automod on yet, so nothing is recorded; only what they hold about people is installed. A host with
  a database of its own sets `log_error_verbosity=terse`, `log_min_error_statement=panic`,
  `log_parameter_max_length=0` and `log_parameter_max_length_on_error=0`; the Compose file sets them. `bot` and `web` warn at start when one differs. Once the log has
  been on, **do not roll back below this release**: an older bot neither purges nor erases these rows, and fails to
  remove a server that has them.
- **`MESSAGE_LOG_RETENTION_DAYS`** (1 to 30, default 7). `bot` does not start when `TOMBSTONE_RETENTION_DAYS` is less
  than this plus 1.
- **Temporary bans.** `/moderation ban` takes an optional `duration` (1 hour to 90 days); the bot lifts the ban at its
  end, also while the module is off, and only when the ban in force is still the one it made. Staff are told of a ban
  that was not lifted. Without `duration` a ban is permanent, as every ban made before is. Run `migrate` (migration
  0009) before the new `bot`, then `command deploy`. An older `bot` on the new schema never lifts a temporary ban until
  it is upgraded again. It also has no text for a `replaced` case in history, and a suspension it records again over an
  alert-only row stays alert-only, so after rolling forward that person is not suspended.
- Module manifests take `systemOrigins`: a `system` actor is refused unless its origin is declared with the capability.
  `ModerationPort` gained `bans` and `mayUnban`, and the moderation service takes `staff` and has `expire`.

### Fixed

- **The tombstone export** puts its new file on disk before it takes the place of the previous one, never writes a file
  that `apply` would refuse, and both commands tell the age of an entry by the database clock, not the host's.
- **The audit row of a refused permission change** names the roles and channels of every refused entry, not only those
  of the first.
- **A member's export is made and sent one file at a time**, named `my-data-<n>.json`; a file no longer says how many
  there are (`parts`). A module's `export` may yield its sections in parts, and `DataService.export` answers files that
  are made as they are read.
- **`tombstones apply` also removes what is past its age**, so that a restored database holds nothing past its retention
  before the bot starts. Departed members and servers wait for the daily purge. A module may declare `expire`, the part
  of its purge that goes by age alone.
- **A module's `purge` hook is run again until it reports `deleted: 0`**, each run committed: a run removes a bounded
  part and counts only the rows it removed.
- **The daily purge removes departed members 100 at a time**, each batch committed, instead of all of them in one
  transaction that a large backlog could keep open past the time of its job.
- **A tombstone dated in the future** is refused with its own error code, `tombstone_in_future`, instead of the one for
  a file that is not a tombstone file.

### Changed

- **The daily reconciliation of moderation reads the ban list in pages** and also runs in servers where the module is
  off.
- **The sample command is no longer installed.** Its data stays declared, so it is still exported, erased and purged.
  `command deploy --global` is no longer refused by the shipped `bot`. Run `command deploy` again to replace the
  registered commands.

- **`web` requires `PUBLIC_URL` and `DISCORD_CLIENT_ID`**, and Compose publishes it on `127.0.0.1:8080`.
- Migration 0006 takes from the `web` database role every right the verification page does not use, until the panel is
  built.
- **`PSEUDONYM_KEY` and `SESSION_KEY` need at least 32 characters**: a shorter one stops the start.
- **Module manifests take `data`**, the data about people the module holds and its export, erase and purge hooks; a
  manifest without it stops the boot. A module that holds none declares `NO_MEMBER_DATA`.
- `bot` no longer has `DELETE` on the server table: a server row goes only through `purge_audit`, once its grace has
  passed.
- The alert channel gets 15 seconds to take an alert, and the direct message to the owner has 15 seconds of its own
  after it.
- `createBotApp` also takes `services.data`.
- **A module is now off in every server until staff turn it on**, the sample module included, with `/bot modules`.
- `createBotApp` takes `services`, `checkCooldown` and `resolveLocale` take and return more, and a module id `bot` is
  refused: the core's slash command is `/bot`.
- Contracts: `AuthorizationRequest` is a union, so a request with neither or both of `capability` and `public` does not
  compile (actors `panel` and `system` added); `InteractionRoles` is now `InteractionContext`. A public component must
  name its `command`, or the boot fails.
- Job and schedule data, and their keys, refuse network addresses by the rule the logger applies.
- `createBotApp` also takes `alerts`, and the mirror store's `saveGuild`, `deleteRole` and `deleteChannel` return the
  commands a removal left with no allowed role or channel.
- **`DISCORD_REVOKE_TOKENS`** for `web`, `true` by default. `false` stops the verification page from revoking the
  Discord token after a sign-in, for a login application shared with other services. The token is still never stored.
  Code that builds the `config` of `createWebApp` by hand now passes `discordRevokeTokens`.

### Added

- **Moderation**, a module that is off in a server until staff turn it on: `/moderation ban`, `unban`, `kick`, `mute`,
  `unmute`, `warn`, `unwarn` and `history`. Cases are numbered per server, the punished member gets a direct message
  with the reason and no staff name, and cases that lost their answer from Discord are checked every 5 minutes. The bot
  needs Ban Members, Kick Members and Moderate Members.
- A limit of bans and kicks per staff member, `PUNISHMENT_LIMIT` (default 10) in `PUNISHMENT_WINDOW_MINUTES` (default
  10), and of 30 cases of any kind. Going over the first suspends the staff member from every sensitive action until the
  server owner runs `/bot unsuspend`, and the owner is told.
- `CASE_RETENTION_DAYS` and `CASE_LINK_DAYS` for `migrate`: how long a case is kept after it closed, and after its
  member erased their data or left. Migrations 0007 and 0008.
- **Two-factor verification page:** staff sign in with Discord, and `web` records for 30 days that the account has
  two-factor authentication on, or removes the record when it does not. The `two_factor_required` refusal says the
  page's address when `bot` has `PUBLIC_URL`.
- **My data:** `/bot data export` gives a member a file with what the bot holds about them in that server, once an hour,
  and `/bot data delete` deletes it after a confirmation button that works for 5 minutes, one deletion an hour. Both
  work for blocked members and for modules that are off.
- A daily retention purge: data of members and of servers the bot was removed from once their grace has passed, audit
  entries and privacy requests after 1 year, two-factor records after 30 days, expired blocks.
- Deletion tombstones, kept `TOMBSTONE_RETENTION_DAYS` (default 45), and `node apps/bot/dist/tombstones.js
  (export <file> | apply <file>)` to delete again what an older backup brought back. An export keeps the entries the
  file already holds, and applying skips what the database still knows.
- Migration 0005: privacy requests, tombstones and the functions that pseudonymize and purge the audit log. The sample
  module has a table of its own, in a migration series that runs after it.
- A change of the schema version of a setting is announced whatever else changed with it, also when the setting is
  removed and written again.
- Blocks, module switches, cooldowns with per-role and per-channel overrides, and the language and gender of each member
  are enforced and used by `bot`; the temporary stand-ins are gone. A blocked member or a disabled module still leaves
  the core's member data commands usable, and no command of a module can claim that.
- `/bot preferences`: a member chooses the language and the form of address of the replies they get.
- `/bot modules`, `language`, `permissions`, `alerts`, `block` and `unblock`: staff configure a server from Discord,
  with menus and buttons. `permissions`, `alerts`, `block` and `unblock` need a recent two-factor confirmation.
- Change alerts: sensitive changes of configuration, and a command left with no allowed role or channel by a deletion,
  are posted in the staff alert channel or sent to the server owner, as one summary above a volume set by
  `ALERT_SUMMARY_THRESHOLD` and `ALERT_WINDOW_MINUTES`.
- Replies can carry select menus.
- Services that write grants, command rules, blocks, module switches, settings and the server language, each with its
  audit row in the same transaction. Grants and rules are written only against the revision that was read, and nobody
  gives, takes or restricts what they do not hold or a role not below their own.
- Module manifests take `botPermissions` and `settings`, checked at boot.
- Migration 0004: the permission revision of a server only grows by one.
- A refused change of grants or command rules is recorded with the role or channel, and the capability or command, that
  was attempted. A panel actor's roles come from the mirror only.
- Permission check (`createAuthorizer` in `bot-core`), used by `bot` for every interaction: capabilities granted to
  roles, command rules by role, channel, thread and category, hierarchy between actor, target and bot, what a role
  carries when it is given, and a two-factor verification of the last 30 days for sensitive capabilities. It reads the
  role mirror and denies when it cannot be trusted. Refused sensitive attempts are audited, limited per actor and
  capability. Until the panel login exists, every sensitive capability is denied, the server owner's included.
- `APP_PROFILE` and `REQUIRE_STAFF_TWO_FACTOR` for `bot` and `web`: two-factor can be turned off only in development,
  and each such start logs a warning.
- Migration 0003: one permission revision per server, changed when a deleted role takes rows with it, and command rules
  that only override a cooldown; a command rule with neither an effect nor a cooldown is refused.
- A two-factor record dated more than 5 minutes ahead of the clock no longer counts as recent.
- Channel rules in a thread the library does not hold use the parent the interaction itself carried.
- Member lists are requested at most one every 600 ms, a list that cannot be saved is asked again after a growing wait,
  and the mirror writes at most 5 servers at once, so that permission checks keep database connections.
- Role mirror: `bot` keeps its servers, roles, channels and members in the database, with the writes of one server in the
  order of its events and a heartbeat every 15 s. A server counts as synchronized only after the complete member list; an
  unavailable server is not a departure; a server left while the bot was away is marked after the next session; a deleted
  role takes its grants and command rules with it, except `allow` rules, so that no command opens up.
- The database sets the departure dates of a server (migration 0002): `bot` cannot write `purge_after`. New optional
  `MEMBER_GRACE_DAYS` (default 30, at least 1), read by `migrate`.
- Message catalogs take plural and gender variants (`_female`, `_male`, then the plural category of the language), and
  the key parity check enforces them. Numbers in message parameters are no longer turned into text.
- CI runs unit and integration tests with coverage and fails below 80% of lines or branches in the critical areas, or
  below the global floor.
- Gateway: discord.js 14.28.1 with only the intents the installed modules declare; one interaction pipeline (allow list
  of servers, block, module switch, permission, cooldown, input) before any handler; `custom_id` treated as untrusted;
  nothing mentions anyone; errors reach the member as a generic text with a reference. A refused token or intents end
  `bot` with exit 78.
- Command deploy as a one-shot step: dry run by default, showing what would be created, changed and removed.
- Review hardening of the gateway: no link previews, and member text cannot form mentions, command links or timestamps;
  logs name the module and command or action of an interaction, never the short id of a `custom_id`; autocomplete drops
  choices Discord would refuse; the start says whether a server list is active; the shipped `bot` refuses
  `deploy --global` while the sample module is installed; tests pin the permission request of every protected target and,
  against the real library, the exit on a refused first connection.
- Optional `ALLOWED_GUILD_IDS`: the bot refuses and leaves every other server.
- A sample module with one public command and one button.
- Numeric Discord error codes are kept in logs and job failures.
- Failed processes are restarted with a growing wait, to stay within the Discord session start limit.
- Runtime base: each process reads its own validated configuration (secrets from files, exit 78 naming the key), logs
  with redaction, answers a health check on the loopback interface and stops cleanly. `bot` and `web` refuse a database
  role that could change the structure.
- Review hardening of the runtime base: direct inserts of audit rows naming the database are refused; the logger
  redacts addresses anywhere in a value; secret files are read once, with the whitespace rule of the role script, and
  plain secret variables are removed after loading; more elevated database memberships are refused; manifest errors name
  the queue and option; no test waits on the clock; a `coverage` script (`@vitest/coverage-v8`).
- Compose: `bot` and `web` come back after a reboot; a refused configuration is held instead of retried, which
  replaces the bounded restarts; secret files with surrounding spaces are refused; the start and stop check fails if a
  secret value is in the logs.
- First database migration (servers and their mirror, audit, change notices and the settings tables, with the rights of
  each role) and a forward-only, checksummed and locked migration runner used by `migrate`.
- Job queues on pg-boss: declared in module manifests, created by `migrate`, used by `bot` with limited rights, with
  ids-only data, only an error code kept on failure and at most 7 days of retention.
- Contracts from the runtime base: the key of a recorded row never changes, the migration runner takes the owner role
  by itself, there is no TLS to a remote database yet, the constant texts pg-boss stores on expiry and shutdown, the id
  `core` and peers never repeated in `devDependencies`.
- Compose creates the database roles and schema rights on first start; CI runs integration tests against PostgreSQL 18
  and starts and stops the stack with throwaway secrets and no outside network.
- Scaffold: pnpm workspace with the shared packages and the `bot`, `web` and `migrate` entry points (no runtime code
  yet), TypeScript strict, ESLint with enforced package boundaries, a manifest check, Vitest, pt-BR and en catalogs
  with a key parity check and `.env.example`.
- CI on pull requests and `main` (lint, typecheck, tests, build, key parity, tarball contents, workflow rules, secret
  scan, image build), a publish workflow triggered by a `v*` tag that is still in dry run and publishes nothing,
  `CODEOWNERS`, Dependabot, a Dockerfile and a Compose file with `postgres`, `migrate`, `bot` and `web`.
- Review hardening of the module boundaries: code is loaded by `import` only, a module manifest reaches no host code,
  module parts stay apart, apps load only their own part, and `pnpm lint` checks pnpm settings, the lockfile and
  pnpmfiles. The release age and the pnpm download hash are pinned, and `pnpm test` runs the release checks.
  Apps and packages may not import `node:vm`, `node:worker_threads` or `node:child_process`.
- Review hardening of CI and containers: an allow list of workflow permissions, every process started in CI and from
  the image, resource limits, dropped capabilities and bounded restarts in Compose, a stricter `.dockerignore`, more
  `CODEOWNERS` paths and a documented way to re-run a failed publication.
- Notes on the scaffold: TypeScript stays on 6.0.x for now, module subpaths are explicit in the packages contract,
  Changesets and package changelogs come before the first publication, and plural message keys are still to be settled.
- Contracts: application database roles cannot create temporary tables; job queues are declared by modules and created
  by `migrate`, never by the bot, with an exact set of rights, limited retention and ids-only job data.
- Phase 0 contracts approved by the maintainers on 2026-12-08; statuses updated.
- Docs aligned with the decisions: ADR-0001 and project structure for shared code published as packages, libraries and
  the full gateway intents list; data rules now cover case evidence, suggestions and quotes.
- Contract of the shared packages, publication on npm and composition (`docs/contracts/packages.md`).
- Phase 0 contracts (`docs/contracts/`): modules, staff permissions, data and "my data", jobs and Discord actions,
  panel API and session, configuration, secrets and database roles.
- Security review applied to those contracts: checks on what a granted role carries, recent two-factor for sensitive
  actions, freshness of the role mirror for panel reads, database-recorded changes with staff alerts, row-level security
  between processes, provenance requirements for consumers, and requirements for the moderation and roles contracts.
- Plan and roadmap (`docs/plan.md`).
- Required Claude Code plugin `discord-dev` (project settings, marketplace, rules in `AGENTS.md`).
- Initial documentation: README, rules for humans and agents, security policy, contributing guide, feature catalog,
  business rules, architecture decision record and project structure.
- Maintainer decisions applied: default anti-nuke limit; the case link never extends case retention and evidence is
  removed on deletion; backup retention is host configuration, with deletion records kept longer than it; Amino removed
  from the network alerts.
- GPL-3.0 license.

### Changed

- Contracts now state the rules that lint enforces: which module part each app loads and the folder layout of a module.
