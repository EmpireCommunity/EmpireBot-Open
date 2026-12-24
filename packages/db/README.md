# @empirecommunity/bot-db

PostgreSQL queries, migrations and migration runner.

Today it holds the connection pool of one database role, the migration runner, the shared migrations and the queries of
the role mirror, of the permission check and of the core services (blocks, switches, settings, grants, command rules,
member preferences), whose writes carry their audit rows, and those of a member's own data: export, erase, purge,
privacy requests and tombstones. An erase builds its filter with `personFilter`, which never builds one without the
member. The sample module's table is in a series of its own (`sampleMigrations`), run after the shared one. Migrations are forward-only SQL files named `NNNN_name.sql`;
an applied file is never edited, since a changed checksum stops the run. Only `migrate` applies them, as the owner role,
under a lock that keeps two runs apart.

Part of [EmpireBot-Open](https://github.com/EmpireCommunity/EmpireBot-Open), licensed GPL-3.0-only. What this package may
depend on is set in the
[packages contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/packages.md).
