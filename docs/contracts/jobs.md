# Contract: jobs and Discord actions (T-22)

Status: **proposed**, pending threat model (T-23). Risk: High (staff powers, bot output).
Decisions: OD-6 (PostgreSQL, no Redis), OD-19, OD-25. Discord facts checked 2026-12-08 with the `discord-dev` plugin
(including its "one token, several processes" blueprint).

## Rule

**Only the `bot` process holds the bot token and talks to Discord as the bot.** One gateway session, one instance,
deploys stop the old one before starting the new one. `web` (and any downstream host) asks through the database. No
other process opens a gateway connection or a bot REST client. (A member's own OAuth token used by `web` is not the
bot token.)

## Two queues

| Queue | For | Who writes |
|---|---|---|
| `action_request` table | requests from another process, with a result | `web`, downstream hosts, `bot` |
| pg-boss (`empirebot_jobs`) | schedules, expiry and internal work of `bot` | `bot` only |

## `action_request`

| Column | Rule |
|---|---|
| `id` | UUID |
| `producer` | set by the database (`DEFAULT current_user`); producers have no right to write it |
| `target` | `bot` (default) or a downstream host |
| `type`, `payload` | a type registered by a module, with a Zod schema; unknown type is rejected |
| `guild_id`, `actor` | who asked: `{ kind, userId, sessionId? }` |
| `idempotency_key` | unique per producer |
| `created_at`, `expires_at` | default lifetime 60 s for requests a person is waiting on |
| `status` | `pending`, `running`, `succeeded`, `failed`, `rejected`, `expired`, `unknown` |
| `result`, `error_code`, `finished_at` | written by the executor; minimal data (ids, codes) |

Each type declares: allowed producers, required capability, `retry: 'safe' | 'never'`, lifetime, and
`keepPayload: false` when it carries text, which clears the payload at the end.

## Execution

1. Producer inserts the row and sends `NOTIFY` in the same transaction. `NOTIFY` only wakes; the executor also polls.
2. Executor claims with `FOR UPDATE SKIP LOCKED`.
3. **Checks again at execution time**, trusting nothing in the row: not expired; producer allowed for the type; payload
   valid; server allowed; module enabled; actor authorized, with hierarchy ([permissions.md](permissions.md)); bot has
   the Discord permission; every channel, role and member belongs to that server; the producer is within its rate
   limit. Each producer is allowed as few types as possible.
4. Calls Discord, writes the result and the audit entry (with the producer).

| Situation | Behavior |
|---|---|
| Executor stops mid-action | a stale `running` row is retried only if `retry: 'safe'`, else marked `unknown` and shown to staff |
| Sending a message | `nonce` (up to 25 characters) with `enforce_nonce`, which deduplicates only for a few minutes: still `never` retried after that |
| Add or remove role, ban, unban | repeating is harmless: `safe` |
| 429 | the library waits as told; no own retry loop |
| 403, 404 | final failure, never retried (invalid requests count toward a block of the whole IP) |
| 401 | the process exits with code 78; no retry |
| Bot offline | rows expire; nothing old runs later |

- Moderation and role changes send `X-Audit-Log-Reason` (1 to 512 characters, URL-encoded) with the actor id and the
  staff reason.
- Messages default to no mentions; a type that mentions says so and needs the actor's right to mention.
- Bulk actions are one request with a target list and limits, a confirmation before it and a per-target result.
- Interaction replies never go through this table: the `bot` answers its own interactions.

## Scheduled work

Expiry (bans, mutes, roles) is a row in a domain table plus a pg-boss job with a start time. On start the `bot`
reconciles the two, so a lost job is rebuilt and an expiry survives restarts. Jobs are idempotent and claimed
atomically. Command registration is a deploy step, never a job.

## Results

The panel reads `status` by id, only for requests of a server where the reader has the matching capability. Rows are
deleted 7 days after they end.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| JB-1 | Trust placed in a row, in its producer and in the actor it names |
| JB-2 | Replay, duplication and late execution of destructive actions |
| JB-3 | Mass or mention-bearing output requested by another process |
| JB-4 | Reading results of another server; text kept in payloads |

## Test plan (risk paths)

- A producer cannot set `producer`, change a row's status or request a type it is not allowed.
- An actor who lost the role between request and execution is rejected.
- A target from another server is rejected.
- Expired rows never run; the same idempotency key runs once; two executors never run one row.
- Crash simulation: `safe` types retry, `never` types end `unknown`.
