# Contract: staff permission model (T-22)

Status: **proposed**, pending threat model (T-23). Risk: High (authorization, staff powers).
Decisions: OD-1, OD-5, OD-23 with D36 (staff need Discord two-factor), OD-25 (the bot never holds `Administrator`).
Features F-009, F-117, F-121. Discord hierarchy checked 2026-12-08 with the `discord-dev` plugin.

## Actor and capability

Authorization happens in the **service**, not in the command or route, with one function:

```ts
authorize({ actor, capability, guildId, channelId?, target? }): Allowed | Denied(reasonKey)
// actor: { kind: 'member' | 'panel', userId } | { kind: 'system', origin }
```

Roles, owner and positions are read from the mirror the `bot` keeps, never from the request. A downstream host may add
an actor kind; it must say how its capabilities resolve, and nothing is granted by default. `system` is only for work
the bot starts itself (expiry, automod) and records which rule started it.

A **capability** is `<module>.<verb>` (`core.permissions.manage`, `moderation.ban`). Sensitive ones are flagged.

## Resolution (first match wins)

1. Unknown capability, actor not a member of the server, or mirror unavailable: **deny**.
2. Server owner, or `Administrator` / `Manage Server` asking for a setup capability (list below): allow (hierarchy
   rules still protect targets).
3. Channel rule of the command denies this channel: deny.
4. Any of the actor's roles has a **deny** for the command or capability: deny.
5. Any of the actor's roles is **granted** the capability: allow.
6. Public command: allow. Otherwise deny.

- Default for staff capabilities: **nobody** but the owner. `@everyone` is a role like the others.
- Setup capabilities: `core.setup`, `core.modules.manage`, `core.permissions.manage`, `core.panel.access`. Discord
  `Administrator` or `Manage Server` gives these and **never** moderation by itself.
- Nobody grants, removes or inherits a capability they do not hold, and nobody edits the rules of a role at or above
  their highest role (owner excepted).
- `default_member_permissions` on commands only hides them in Discord; this check is the one that counts.
- Deleting a role removes its grants.

## Hierarchy (actions on a member or a role)

| Rule | |
|---|---|
| Target is not the actor, the server owner or the bot | punishments |
| Actor's highest role is strictly above the target's (owner excepted) | punishments, role changes |
| Bot's highest role is strictly above the target member or the role | Discord refuses otherwise |
| A granted role is below both the actor and the bot | role grants |
| A self-assignable role carries no moderation or management permission | self-roles |

The bot also needs the Discord permission itself; a missing one is explained to the actor. Each refusal says why
without revealing other people's data. Bulk actions check every target and report those skipped.

## Blocked from the bot (F-009)

A blocked member gets no reply and earns nothing. The block has author, reason and optional expiry. The server owner
cannot be blocked; blocking follows the hierarchy.

## Two-factor and freshness

- Panel access requires `mfa_enabled` from the Discord login ([panel.md](panel.md)). Configurable; on by default.
- Panel writes require a fresh mirror: `bot` heartbeat within 60 s and the server fully synchronized since the current
  gateway session. After a new Identify (not a Resume) the server is stale until members are synchronized again.

## Audit

Every grant change, block and staff action writes `audit_event` in the same transaction as the change: actor,
capability, target, outcome, reason, time. Denied sensitive attempts are recorded too. No message content.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| PM-1 | The resolution function and every caller that must use it |
| PM-2 | Changing grants (escalation), role grants and self-assignable roles |
| PM-3 | The mirror as the source of roles: staleness, missed events, role deletion |
| PM-4 | Hierarchy between actor, target and bot |

## Test plan (risk paths)

- Table-driven tests of the resolution order, including deny over grant and no grant meaning no.
- Escalation: granting what one lacks or editing a higher role is refused.
- Hierarchy: equal position, higher target, owner, bot and self are refused.
- Stale or missing mirror denies panel writes.
- End to end: the same command allowed and denied by role and by channel.
