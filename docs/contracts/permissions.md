# Contract: staff permission model (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code.
Risk: High (authorization, staff powers).
Decisions: OD-1, OD-5, OD-23 with D36 (staff need Discord two-factor), OD-25 (the bot never holds `Administrator`),
OD-35 (recent two-factor for sensitive actions), OD-40 (roles checked from the bot's mirror).
Features F-009, F-117, F-121. Discord hierarchy and interaction fields checked 2026-12-08 with the `discord-dev` plugin.

## Actor and capability

Authorization happens in the **service**, not in the command or route, with one function:

```ts
authorize({ actor, guildId, channelId?, command?, capability?, public?, target?, interaction? })
  : Allowed | Denied(reasonKey)
// actor: { kind: 'member' | 'panel', userId } | { kind: 'system', origin }
// command: key of the command whose channel rules and denies apply
// capability: absent only with public: true, which only the router sets, from the manifest
// interaction: { actorRoleIds, targetUserId?, targetRoleIds? } from the interaction being handled
```

A downstream host may add an actor kind; it must say how its capabilities resolve and how it meets the two-factor
rule below, and nothing is granted by default. `system` is only for work the bot starts itself (expiry, automod) and
records which rule started it.

A **capability** is `<module>.<verb>` (`core.permissions.manage`, `moderation.ban`). It is flagged **sensitive** when it
punishes or lifts a punishment, grants a role, acts on many members at once, or changes grants or command rules.

## Where roles and permissions come from

| Handling | Actor's and target's roles | Role definitions and server owner |
|---|---|---|
| An interaction | the interaction Discord delivered (newer than the mirror) | mirror |
| Panel, action request, job | mirror | mirror |

`interaction` is filled only by the interaction router, never from `custom_id`, options or modal fields. Its
`member.permissions` value is the permission **in that channel**, so it is never used as a server-wide permission.

The router fills the target only for a user command, or for a slash command that declares **exactly one** `user` option
(a `role` option does not count); never for a component or a modal. And:

- `targetUserId` and `targetRoleIds` are both present or both absent. `authorize` uses `targetRoleIds` only when the
  target it is checking is that same user.
- Absent means **unknown**, never "no roles": a hierarchy check without them denies, until the mirror lookup is defined.
- A resolved user without member data (not in the server) leaves both absent, not an empty list.
- Neither list holds `@everyone`: `authorize` adds the server id where a rule needs it.

## Resolution (first match wins)

1. Unknown capability, actor not a member of the server, or mirror unavailable: **deny**.
2. Server owner, or `Administrator` / `Manage Server` asking for a setup capability (list below): allow (hierarchy
   rules still protect targets).
3. Channel rule of the command denies this channel: deny.
4. Any of the actor's roles has a **deny** for the command or capability: deny.
5. Any of the actor's roles is **granted** the capability: allow.
6. Public command: allow. Otherwise deny.

The router calls `authorize` for public commands too, so that channel rules and denies apply to them. A request with
neither a capability nor `public` is denied.

An "allow" for a sensitive capability then passes the [two-factor check](#recent-two-factor-verification).

- Default for staff capabilities: **nobody** but the owner. `@everyone` is a role like the others.
- Setup capabilities: `core.setup`, `core.modules.manage`, `core.permissions.manage`, `core.panel.access`. Discord
  `Administrator` or `Manage Server` gives these and **never** moderation by itself.
- Nobody grants, removes or inherits a capability they do not hold, and nobody edits the rules of a role at or above
  their highest role (owner excepted).
- `default_member_permissions` on commands only hides them in Discord; this check is the one that counts.
- Deleting a role removes its grants.

## Hierarchy (actions on a member or a role)

| Rule | Applies to |
|---|---|
| Target is not the actor, the server owner or the bot | punishments |
| Actor's highest role is strictly above the target's (owner excepted) | punishments, role changes |
| Bot's highest role is strictly above the target member or the role | Discord refuses otherwise |
| A granted role is below both the actor and the bot | role grants |

The bot also needs the Discord permission itself; a missing one is explained to the actor. Each refusal says why
without revealing other people's data. Bulk actions check every target and report those skipped.

## Role contents

Position is not enough: **what the role carries** is checked too, **at the moment the role is given**, against the
current, synchronized mirror (a role can gain permissions after it was configured). "Effective permissions" are the
server-wide ones from `@everyone` and the member's roles (`Administrator` means all).

**Dangerous permissions:** `Administrator`, `ManageGuild`, `ManageRoles`, `ManageChannels`, `ManageWebhooks`,
`ManageGuildExpressions`, `KickMembers`, `BanMembers`, `ModerateMembers`, `ManageMessages`, `ManageNicknames`,
`ManageThreads`, `ManageEvents`, `MentionEveryone`, `ViewAuditLog`, `MuteMembers`, `DeafenMembers`, `MoveMembers`,
`ViewCreatorMonetizationAnalytics`, `PinMessages`, `BypassSlowmode`.

Rule: **every permission Discord marks as requiring two-factor is on this list** (the list holds more than those). It is
checked again at each update of the Discord libraries, and a newly marked permission is added before the update merges.

| How the role is given | Rule |
|---|---|
| On a staff member's order (command, panel, temporary role) | every permission of the role is contained in the actor's effective permissions (owner excepted); a dangerous permission that a channel overwrite gives the role counts as part of the role |
| Chosen by the member (command, button, menu, reaction) | no dangerous permission, server-wide or by channel overwrite; every server-wide permission of the role is already among the member's |
| Verification | no dangerous permission; beyond what the member already has, only viewing and speaking (`ViewChannel`, `ReadMessageHistory`, `SendMessages`, `Connect`, `Speak`) |
| By another bot rule (on join, level, shop) | no dangerous permission, server-wide or by channel overwrite |

Configuring a role for any of the last three rows also needs the configuring staff member to pass the first row. A
channel overwrite that only gives access to a channel is allowed (opt-in channels). Discord hides the overwrites of
channels the bot cannot view, so those cannot be checked: the setup diagnostics say so.

## Recent two-factor verification

A sensitive capability, used by an actor of kind `member` or `panel` (**the server owner included**), also needs that
person to have **logged in to the panel with Discord two-factor enabled within the last 30 days** (OD-35).

- The record is `staff_verification` ([data.md](data.md)), written by `web` from the `mfa_enabled` value of the Discord
  login ([panel.md](panel.md)). A login that returns no two-factor removes it.
- Anyone who holds `core.panel.access` or any sensitive capability can log in for this. Without panel access the login
  records the verification and opens no session.
- Checked at execution time, also by the executor of [action requests](jobs.md). Without it: deny with
  `two_factor_required`, and the answer says to log in to the panel.
- Not required for `system` actors, nor for roles a member chooses for themselves.
- On by default. Only the host configuration can turn it off, never a panel or server setting.

## Blocked from the bot (F-009)

A blocked member gets no reply and earns nothing. The block has author, reason and optional expiry. The server owner
cannot be blocked; blocking follows the hierarchy.

## Panel two-factor and freshness

- Panel access requires `mfa_enabled` from the Discord login ([panel.md](panel.md)). Host configuration; on by default.
- The mirror is **fresh** when the `bot` heartbeat is within 60 s and the server is fully synchronized since the current
  gateway session. After a new Identify (not a Resume) the server is stale until members are synchronized again. What
  each panel request needs: [panel.md](panel.md#mirror-freshness).

## Audit

Every grant change, block and staff action writes `audit_event` in the same transaction as the change: actor,
capability, target, outcome, reason, time. Denied sensitive attempts are recorded too, **with a limit per actor and
capability** (repeats inside a short window are counted, not written one by one). No message content. Changes to grants,
command rules, settings and module switches are also recorded by the database itself
([runtime.md](runtime.md#change-records)) and the sensitive ones are announced ([jobs.md](jobs.md#change-alerts)).

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| PM-1 | The resolution function, the two-factor check and every caller that must use them |
| PM-2 | Changing grants (escalation), role grants and self-assignable roles |
| PM-3 | Sources of roles: the interaction, the mirror, staleness, missed events, role deletion |
| PM-4 | Hierarchy and role contents between actor, target and bot |

## Test plan (risk paths)

- Table-driven tests of the resolution order, including deny over grant and no grant meaning no.
- Escalation: granting what one lacks or editing a higher role is refused.
- Hierarchy: equal position, higher target, owner, bot and self are refused.
- Role contents: each row of the table, a role that gained a dangerous permission after configuration, and a dangerous
  channel overwrite are refused.
- Two-factor: no record, a record older than 30 days and the owner without a record are denied; clock injected.
- Interaction roles win over an older mirror; values from `custom_id` or options never become roles.
- Stale or missing mirror denies panel writes and personal-data reads.
- End to end: the same command allowed and denied by role and by channel.
