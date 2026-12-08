# @empirecommunity/bot-core

Configuration, logging, module registry, permissions and queues.

Today it holds the runtime base:

- the only reader of the environment, with one configuration per process (`loadBotConfig`, `loadWebConfig`,
  `loadMigrateConfig`);
- a logger that keeps event types and opaque ids and redacts the rest;
- a health endpoint on the loopback interface, and the start and stop of a process;
- in `@empirecommunity/bot-core/queues`, the job queues over pg-boss, which is an optional peer: `migrate` creates the
  queues that module manifests declare, and `bot` only uses them.

`zod` and `pg-boss` are peer dependencies: the consumer declares them, at one exact version (`pg-boss` only to use the
queues).

Module registry and permissions are not here yet. Part of
[EmpireBot-Open](https://github.com/EmpireCommunity/EmpireBot-Open), licensed GPL-3.0-only. What this package may depend
on is set in the
[packages contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/packages.md).
