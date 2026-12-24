# @empirecommunity/bot-core

Configuration, logging, module registry, permissions and queues.

Today it holds the runtime base:

- the only reader of the environment, with one configuration per process (`loadBotConfig`, `loadWebConfig`,
  `loadMigrateConfig`);
- a logger that keeps event types and opaque ids and redacts the rest;
- the permission check of the [permissions
  contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/permissions.md)
  (`createAuthorizer`): it reads the role mirror for every request, fails closed and records refused sensitive attempts.
  Call `close()` before the database pool ends;
- the services behind the checks and the staff changes: blocks, module switches, module settings and server language,
  grants and command rules (against the revision that was read, with no escalation), cooldowns (in memory) and the
  language and gender of each member. Every staff change writes its audit row in the same transaction;
- the core's manifest (`coreManifest`): its capabilities, `/bot preferences`, `/bot data`, its settings, its two queues
  and the data the core tables hold about people;
- a member's own data (`createDataService`): export, confirmed erase, the retention purge and the tombstones, which run
  the `data` hooks of every installed module;
- a health endpoint on the loopback interface, and the start and stop of a process;
- in `@empirecommunity/bot-core/queues`, the job queues over pg-boss, which is an optional peer: `migrate` creates the
  queues that module manifests declare, and `bot` only uses them.

`zod` and `pg-boss` are peer dependencies: the consumer declares them, at one exact version (`pg-boss` only to use the
queues).

The module registry is not here yet. Part of
[EmpireBot-Open](https://github.com/EmpireCommunity/EmpireBot-Open), licensed GPL-3.0-only. What this package may depend
on is set in the
[packages contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/packages.md).
