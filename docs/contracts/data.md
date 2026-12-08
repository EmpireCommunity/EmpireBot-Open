# Contract: data v1 and "my data" (T-22)

Status: **proposed**, pending threat model (T-23). Risk: High (personal data, deletion).
Decisions: OD-7, OD-23 with D22 (backups 30 days) and D42 (retention), OD-24 (retention values), F-123.
Access by role: [runtime.md](runtime.md).

## Rules for every table

- Carries `guild_id` when the data belongs to a server, and **every query filters by it**. One server's data is never
  visible to another.
- Discord ids are `bigint` in the database and strings in TypeScript.
- Store only what a feature needs. No message content, e-mail or IP address in any F0 table; no member names except
  those listed below.
- A table that refers to a person declares it in a module data declaration (purpose, retention, deletion). A CI test
  reads the schema and fails on an undeclared user column.

## Tables of F0

| Table | Main fields | Personal data: purpose, retention, on erase |
|---|---|---|
| `guild` | id, name, owner id, joined, left, purge after | owner id: authorization; deleted with the server |
| `guild_module`, `guild_setting` | module, enabled, JSON with schema version and `revision` (server language under `core`), updated by | updated by: accountability; anonymize |
| `guild_role`, `guild_channel`, `guild_sync` | names, positions, permissions, flags, sync state, heartbeat | none. Channels flagged as obfuscated are kept as hidden, never by name |
| `member`, `member_role` | user, locale, gender, joined, left, roles | authorization, language; 30 days after leaving (configurable); delete |
| `staff_profile` | user, display name (only holders of a panel capability) | panel readability; removed with the capability; delete |
| `member_block` | user, reason, author, expiry | protects the server; while active; kept on erase while active |
| `permission_grant`, `command_rule` | role or channel, command or capability, effect, cooldown override | none |
| `audit_event` | actor, action, target, outcome, reason, time | accountability; 1 year; pseudonymize |
| `action_request` | see [jobs.md](jobs.md) | execute and report; 7 days after the end |
| `panel_session`, `oauth_flow` | hashes, user, times, two-factor flag | login; 7 days after expiry; delete |
| `outbox_event`, jobs | ids and event data | delivery; 7 days after completion |
| `privacy_request` | user, kind, status, times | proof of handling; 1 year; kept |
| `deletion_tombstone` | server, user, scope, time | reapply deletions after a restore; 35 days |

Technical logs are rotated after 14 days and hold no personal data. Module tables arrive with their modules (cases and
message log: their own contracts; message log default 7 days, configurable).

## Data hooks

```ts
data: {
  fields: [{ table, column, purpose, retention, onErase: 'delete' | 'anonymize' | 'keep', keepReason? }],
  export(ctx, { guildId, userId }): ExportSection[],
  erase(ctx, { guildId, userId }, tx): EraseReport,
  purge(ctx, now, tx): PurgeReport,
  eraseGuild(ctx, guildId, tx): void,
}
```

All hooks are **idempotent**, take the clock as an argument and run for every installed module, enabled or not.

## "My data"

| Step | Rule |
|---|---|
| Who | only the member about their own data, in the server where it is stored; staff cannot request it for someone else |
| Export | JSON with one section per module, delivered only to the requester (ephemeral, or DM if too slow or large). Other people's ids and text are left out |
| Erase | confirmation by the same member with a short expiry, then one job running every `erase` hook |
| Kept | cases and ledger entries keep their numbers and lose the link to the person, except while a punishment is active (then user, reason and date) |
| Mirror | preferences are deleted; the id and roles of someone still in the server are mirrored again, as authorization needs them |
| Audit | rows are pseudonymized with a keyed hash |
| Record | a `privacy_request` and a tombstone; partial failure keeps the request open and retries |

**Leaving a server:** data is purged after the grace period (default 30 days). **Bot removed:** all data of the server
is deleted after the same period; coming back cancels it.

**Backups** expire within 30 days. A tombstone inside the database would be lost by restoring an older backup, so the
operator exports tombstones apart from the backups and the restore procedure reapplies them before the bot starts.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| DT-1 | Export: whose data goes into the file and who receives it |
| DT-2 | Erase and purge: irreversible deletion, scope and server isolation |
| DT-3 | Evading a block or punishment through erase or leaving |
| DT-4 | Backups, restore and tombstones |
| DT-5 | Migrations that delete or rewrite personal data |

## Test plan (risk paths)

- Export holds the requester's data only, in that server only.
- Erase twice gives the same result, runs for disabled modules and keeps exactly what the table above keeps.
- Purge boundaries with an injected clock; nothing of another server is touched.
- Restore an older backup, reapply tombstones: the erased data is gone again.
- Schema test fails on a user column without a declaration. End to end: export, then erase.
