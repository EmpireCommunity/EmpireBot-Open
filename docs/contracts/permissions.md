# Contract: staff permission model (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code.
Risk: High (authorization, staff powers).
Decisions: OD-1, OD-5, OD-23 with D36 (staff need Discord two-factor), OD-25 (the bot never holds `Administrator`),
OD-35 (recent two-factor for sensitive actions), OD-40 (roles checked from the bot's mirror).
Features F-009, F-117, F-121. Discord hierarchy and interaction fields checked 2026-12-08 with the `discord-dev` plugin.

Sections changed for the module system are **proposed** until the maintainers approve them ([README](README.md)).

## Actor and capability

Authorization happens in the **service**, not in the command or route, with one function:

```ts
authorize(request: AuthorizationRequest): Allowed | Denied(reasonKey)

type AuthorizationRequest = {
  guildId: string
  channelId?: string    // channel rules apply only when present
  command?: string      // key of the command whose command rules apply
  target?: { userId: string } | { roleId: string; userId?: string; change?: 'add' | 'remove' }   // absent: add
  batch?: object        // the requests of ONE save: the channels of a server are read once for all that pass the same object
} & (
  | { actor: { kind: 'member'; userId }; interaction?: InteractionContext; capability: string }
  | { actor: { kind: 'member'; userId }; interaction?: InteractionContext; public: true; command: string }
  | { actor: { kind: 'panel'; userId }; capability: string }
  | { actor: { kind: 'system'; origin: string }; capability: string }
)
// InteractionContext: { actorRoleIds, targetUserId?, targetRoleIds?, threadParentId?: string | null }
// public: true is set only by the router, from the manifest, and never together with a capability
```

The type is a union, so a request with neither or both of `capability` and `public` does not compile, and it is still
denied at run time. A `panel` actor is resolved like a member, from the mirror. A `system` actor (`origin` is a code,
`<module>.<rule>`) has no grants, denies or command rules: it is allowed for a declared capability, never against the
server owner or the bot (the one exception is [removing a role at its end](#hierarchy-actions-on-a-member-or-a-role)),
and role grants follow the "another bot rule" row of [role contents](#role-contents). Each
origin is declared in its module's manifest with the capabilities it may use (`systemOrigins`); any other pair is refused.
A `system` actor is made only by code of the `bot`, **never from data**: an actor read from a row, a job, an interaction
or a request of another process is `member` or `panel`.

### System origins

An origin starts with its module's id; a capability of another module is allowed there only if that module is installed,
else the boot fails.

| Origin | May use |
|---|---|
| `moderation.expiry` | `moderation.ban` |
| `automod.flood`, `automod.repeated` | `moderation.mute` |
| `automod.bait` | `moderation.mute`, `moderation.ban` |
| `roles.join` | `roles.assign`, only to add, and only a configured join role |
| `roles.expiry` | `roles.assign`, only to remove, and only the role of a due record |

`authorize` checks the pair and the `change`; which role is configured or due, the service that asks checks.

### Staff roles

Where a rule asks **who is staff** (today, who [automod](messages.md) never acts on), a member is staff who holds a role
**other than `@everyone`** with `Administrator`, `ManageGuild`, `ManageRoles`, `ManageChannels`, `KickMembers`,
`BanMembers`, `ModerateMembers` or `ManageMessages`, or with a grant (`allow`) of a sensitive capability. The server owner
is staff. A [suspended](moderation.md#limit-and-suspension) member is not. Settings screens that exempt staff list the
roles exempt this way. Every contract that says "staff role" means this list.

**Two lists, never one** (`STAFF` and `DANGEROUS` in code). This list answers **who is staff**, so it is narrow and
`@everyone` never counts. The [dangerous permissions](#role-contents) answer **what a role the bot gives may carry**, so they are broad: they hold
permissions that a role for everybody or a cosmetic one often has. A change to one does not change the other.

A downstream host may add an actor kind; it must say how its capabilities resolve and how it meets the two-factor
rule below, and nothing is granted by default. `system` is only for work the bot starts itself (expiry, automod) and
records which rule started it.

A **capability** is `<module>.<verb>` (`core.permissions.manage`, `moderation.ban`). It is flagged **sensitive** when it
punishes or lifts a punishment, grants a role, acts on many members at once, or changes grants or command rules.

### Core capabilities

| Capability | Allows | Sensitive | Setup |
|---|---|---|---|
| `core.setup` | setup assistant and diagnostics | no | yes |
| `core.modules.manage` | module switches, server language | no | yes |
| `core.permissions.manage` | grants, command rules, staff alert channel | yes | yes |
| `core.panel.access` | opening the panel | no | yes |
| `core.audit.read` | reading the audit log | no | no |
| `core.members.block` | blocking a member from the bot and unblocking | yes | no |

The core command `/bot unsuspend user` lifts a [suspension](moderation.md#limit-and-suspension): it needs
`core.permissions.manage` and, checked in the service, the server owner.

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
- Absent means **unknown**, never "no roles". `authorize` then reads the target from a **fresh** mirror; a mirror that is
  not fresh denies. Only a fresh mirror can say that a user is not a member (and so has no roles).
- A resolved user without member data (not in the server) leaves both absent, not an empty list.
- Neither list holds `@everyone`: `authorize` adds the server id where a rule needs it.
- `threadParentId` is present only for a thread, and `null` when its parent is not known.

What a mirror that is not fresh allows:

| State of the server in the mirror | Interaction | Panel, action request, job |
|---|---|---|
| Never fully synchronized, or the query fails | deny | deny |
| Synchronized before, not fresh now | resolved with the stored rows; sensitive capabilities and role changes are denied | deny, except the panel reads that [panel.md](panel.md#mirror-freshness) allows with an older mirror |
| Fresh | resolved | resolved |

An interaction is itself proof that the actor is a member; for the other actors the mirror must list them as one.

## Resolution (first match wins)

1. Unknown capability, actor not a member of the server, or mirror unavailable: **deny**.
2. Server owner, or `Administrator` / `Manage Server` asking for a setup capability (list below): allow (hierarchy
   rules still protect targets).
3. The command's [channel rules](#command-rules) refuse this channel: deny.
4. The command's role rules refuse the actor, or any of the actor's roles has a **deny** for the capability: deny.
5. Any of the actor's roles is **granted** the capability: allow.
6. Public command: allow. Otherwise deny.

The router calls `authorize` for public commands too, so that channel rules and denies apply to them. A request with
neither a capability nor `public` is denied.

An "allow" for a sensitive capability then passes the suspension check and the
[two-factor check](#recent-two-factor-verification).

`authorize` reads `staff_suspension` ([moderation.md](moderation.md#limit-and-suspension)): a `member` or `panel` actor
suspended in that server is refused every sensitive capability, of the core and of any module, with `actor_suspended`.
The server owner is excepted, and a row written for the owner's refusal suspends nobody, also after ownership moves.

- Default for staff capabilities: **nobody** but the owner. `@everyone` is a role like the others.
- Setup capabilities: `core.setup`, `core.modules.manage`, `core.permissions.manage`, `core.panel.access`. Discord
  `Administrator` or `Manage Server` gives these and **never** moderation by itself.
- Nobody grants, removes or inherits a capability they do not hold, and nobody edits the rules of a role at or above
  their highest role (owner excepted).
- `default_member_permissions` on commands only hides them in Discord; this check is the one that counts.
- Deleting a role removes its grants.

## Command rules

A command rule (F-117) **only restricts**; it never gives a capability. To let a role use a staff command, grant the
capability.

- Per command and per subject type (role, channel): any matching `deny` refuses; when the command has at least one
  `allow` of that type, one of them must match. A role rule matches any of the actor's roles, `@everyone` included.
- A channel rule matches the channel, the parent channel of a thread and the category above them. A thread with an
  unknown parent is refused when the command has any channel rule, so that opening a thread never avoids a rule.
- A row may carry only a cooldown override, with no effect.
- **Deleting a role or a channel never widens access.** The `allow` rules that name it are **kept**: they match no one, so
  a command whose allowed roles (or channels) are all gone refuses everyone the rules apply to (resolution steps 3 and 4)
  until staff change them. A deleted role loses its other rules; rules of a deleted channel are all kept.
- A stored rule whose role or channel no longer exists can be kept or removed, never added; removing it needs
  `core.permissions.manage` (there is no role position to compare).
- The core's [member data](data.md#my-data) and preference commands accept **no** rule, deny or cooldown override: a
  server cannot keep a member from them.
- Every exemption (this one, the block and the module switch) is decided by a fixed list of the core's own command keys
  in `bot-core`, matched with the core manifest. **No manifest field grants one.**

## Cooldown

Per server, member and command, kept in memory (one bot instance; a restart forgets it). Seconds that apply: the
smallest override among the actor's roles; else the override of the channel (the thread, then its parent, then the
category); else the manifest. `0` is no cooldown. Autocomplete has none. A component has one only when its manifest
declares `cooldownSeconds`: per member and module, shared by the components that declare one, with no override, checked
before anything is read (the block included).

## Changing grants and command rules

One service writes them, for Discord and the panel alike. Each server has one **permission revision**
([data.md](data.md)): in one transaction the service locks it, refuses a stale value, applies the difference, increments
it and writes the audit rows. Deleting a role increments it too.

Who may add, change or remove an entry (each one is authorized; an entry sent back unchanged needs nothing). All need
`core.permissions.manage`. The owner is excepted from both columns:

| Entry | Actor holds | Role below the actor's highest |
|---|---|---|
| Grant (`allow` or `deny`) | the capability granted | yes |
| Role rule of a command with a capability | the capability the command declares | yes |
| Channel rule of a command with a capability | the capability the command declares | not applicable |
| Role rule of a `public` command | nothing more | yes |
| Channel rule of a `public` command | nothing more | not applicable |

- **Holding** a capability: a role of the actor (`@everyone` included) is granted it and none is denied it; for a setup
  capability, `Administrator` or `Manage Server` is enough. Command rules and the channel do not count.
- Rows that only override a cooldown follow the same table.
- An entry whose role or channel no longer exists can be removed, never added or changed. No position is compared, but
  the capability column still applies: removing the last `allow` rule widens the command.
- An entry of a command or capability that no installed manifest declares can only be removed. Removing a grant still
  needs the capability. Removing a rule of such a command needs only `core.permissions.manage` and, for a role rule, the
  position: this is accepted, although the command is less restricted if its module returns, because a rule never gives
  a capability.
- A rule for a command that accepts none ([member data and preferences](#command-rules)) is refused.
- **Roles members get by themselves** (join, verification and panel roles, [joining-roles.md](joining-roles.md)) take no
  capability: adding an `allow` for one, or turning a `deny` into one, is refused, never a `deny`, a removal or an entry sent back unchanged. The refusal
  names the setting that holds the role. It comes after the role was found, so its id is of a real role and is recorded
  as such (`namesRealEntry`). Settings that cannot be read do not refuse the grant: the check at each giving
  stands. The other way round, a module that saves a `powerRoles` setting refuses such a role. **All these writes,
  `roles` settings included, lock the server's permission revision**, so that they cannot cross.
- **A role that members already hold:** before adding an `allow`, or a role to a `powerRoles` setting or to a self-given
  setting, the screen shows how many members hold the role (of `@everyone`, the members present) and asks for
  confirmation when anyone does.

## Hierarchy (actions on a member or a role)

A `target` with `roleId` is a role change (and, with `userId`, of that member). A `target` with only `userId` is an
action on that member, and nobody is their own target. A **self choice** is a `public` request of a `member` whose
target is `{ roleId, userId }` with their own id; **any other `public` request with a target is denied**.

| Rule | Applies to |
|---|---|
| Target is not the actor, the server owner or the bot | actions on a member |
| Actor's highest role is strictly above the target member's (owner excepted) | actions on a member; role changes on a member by staff |
| The role is below the actor's highest role (owner excepted) | role changes by staff |
| Bot's highest role is strictly above the target member's | actions on a member, **not** role changes (Discord does not ask it) |
| The role is below the bot's highest role, and is neither `@everyone` nor managed by an integration | every role change |

A self choice skips the two actor rows. `authorize` does not know which roles are offered: whoever offers one checks that
it is in its configured set.

**Removing** (`change: 'remove'`):

| Who removes | Checked |
|---|---|
| Staff, on their order | like giving |
| A member, from themselves | the role is below the bot's, not `@everyone` or managed, and **does not restrict**: no `deny` grant, no `deny` command rule, no channel overwrite that denies it something. Taking such a role away would lift a restriction |
| `roles.expiry` | the role is below the bot's, not `@everyone` or managed, whoever the member is, the server owner and the bot included |

A `system` origin other than `roles.join` and `roles.expiry` may only add: a rule of another module cannot take a role
back.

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
| Verification | no dangerous permission, server-wide or by channel overwrite; beyond what the member already has, only viewing and speaking (`ViewChannel`, `ReadMessageHistory`, `SendMessages`, `Connect`, `Speak`) |
| By another bot rule (on join, level, shop) | no dangerous permission, server-wide or by channel overwrite |

`authorize` applies "chosen by the member" to every self choice. The verification row applies when the service marks the
request `purpose: 'verification'`, **never from input**, and only for the configured verification role.

**Capability grants and settings** count too, since Discord knows nothing of them and a role with no permission can carry
power in the bot:

| How the role is given | Grants (`allow`) of any capability to the role |
|---|---|
| On a staff member's order | the actor [holds](#changing-grants-and-command-rules) every one (owner excepted) |
| Chosen, verification, any bot rule | **none** |

A role that a module's settings give power or exemption ([`settings.powerRoles`](module.md#settings-and-switches)) counts
as holding a grant, whether that module is on or off; on a staff member's order, the actor holds that module's
`settings.capability`. Such a setting that cannot be read refuses the giving.

**Channel access.** Offering or giving a role on a staff member's order also needs the actor (owner excepted) to hold, in
every channel where an overwrite allows the role something, what that overwrite allows, computed with role and member
overwrites **read from Discord**: the mirror has no member overwrites. When Discord cannot be read, the request is refused.

**A permission bit the bot does not know** counts as dangerous for every way but the staff one.

Configuring a role for any of the last three rows also needs the configuring staff member to pass the first row. A
channel overwrite that only gives access to a channel is allowed (opt-in channels). Discord hides the overwrites of
channels the bot cannot view, so those cannot be checked: while a server has such channels, saving a role for any use asks
for a confirmation that says how many, and the audit row records it.

## Recent two-factor verification

A sensitive capability, used by an actor of kind `member` or `panel` (**the server owner included**), also needs that
person to have **signed in with Discord on the web, with two-factor enabled, within the last 30 days** (OD-35).

- The record is `staff_verification` ([data.md](data.md)), dated by the database and written by `web` from the
  `mfa_enabled` value of the Discord
  login ([the verification page](panel.md#first-version-the-verification-page), later also the panel login). A login
  that returns no two-factor removes it.
- A record counts when it is at most 30 days old and dated **at most 5 minutes ahead** of the clock of the process that
  checks, because the clock that dated it may differ. One dated further ahead is refused, so that a future date never
  keeps a verification alive.
- Anyone who holds `core.panel.access` or any sensitive capability can log in for this. Without panel access the login
  records the verification and opens no session.
- Checked at execution time, also by the executor of [action requests](jobs.md). Without it: deny with
  `two_factor_required`, and the answer says to verify on the web, with the address when the host configured it.
- Not required for `system` actors, nor for roles a member chooses for themselves.
- Always on in production. `REQUIRE_STAFF_TWO_FACTOR=false` exists for development only
  ([runtime.md](runtime.md#configuration)); no panel or server setting turns it off.
- The record is written only by `web`, at a Discord login. **Until the verification page exists, every sensitive
  capability is denied, the server owner's included**, by design; no release ships before it.

## Blocked from the bot (F-009)

A blocked member gets no reply and earns nothing. The block has author, reason (1 to 512 characters) and optional
expiry, and needs `core.members.block`. The server owner, the bot and the actor cannot be blocked; blocking follows the
hierarchy. **One exception:** a blocked member still uses the core's [member data](data.md#my-data) commands.

## Role mirror

The bot keeps `guild`, `guild_role`, `guild_channel`, `member`, `member_role` and `guild_sync`.

- Writes of one server run **one at a time, in the order received**. A full synchronization is one of them, so a later
  event is never overwritten by an older snapshot. It never writes a member's language or gender.
- A server is fresh only after a **complete** member list was applied. A list that failed or is partial changes no
  membership and leaves the server stale.
- A member who left loses their mirrored roles at once and is marked left; coming back clears the mark.
- A server is marked left only when the bot was removed, **never when Discord reports it as unavailable**. The database
  sets the dates ([runtime.md](runtime.md#server-departure-dates)). After a new session, a known
  server the bot is no longer in is marked the same way.
- A deleted role takes its grants and its command rules **except `allow`** ([command rules](#command-rules)), also when
  the deletion is found by a synchronization.
- `heartbeat_at` is written at least every 20 s while the gateway is connected.

## Panel two-factor and freshness

- Panel access requires `mfa_enabled` from the Discord login ([panel.md](panel.md)), under the same setting and the same
  limits as above.
- The mirror is **fresh** when the `bot` heartbeat is within 60 s and the server is fully synchronized since the current
  gateway session. After a new Identify (not a Resume) the server is stale until members are synchronized again. What
  each panel request needs: [panel.md](panel.md#mirror-freshness).

## Audit

Every grant change, block and staff action writes `audit_event` in the same transaction as the change: actor,
capability, target, outcome, reason, time. Denied sensitive attempts are recorded too, **with a limit per actor and
capability**: the first is written, repeats within 10 minutes are only counted, and one row with the count follows. The
row of a refused change of grants or command rules names the first refused entry, without a target when that one was
refused as unknown or as taking no rule. Its `detail` holds the ids of the roles and channels refused as not allowed or
above the actor (`refusedIds`, the first 100, separated by spaces) and how many there are (`refusedIdCount`). No message
content. Changes to grants,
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
- Two-factor: no record, a record older than 30 days, one dated more than 5 minutes ahead and the owner without a record
  are denied; clock injected.
- Interaction roles win over an older mirror; values from `custom_id` or options never become roles.
- Deleting the only allowed role of a command, by event and by synchronization, leaves the command refused.
- Command rules: an `allow` list refuses everyone else and gives no capability; a thread inherits its channel's rules and
  one with an unknown parent is refused; member data commands accept no rule.
- A module command that looks like a core member data command gets no exemption.
- Mirror: a partial member list and an unavailable server change nothing; each state of the table above.
- Two writers with the same permission revision: one is refused.
- A rule of a command whose capability the actor lacks is refused, the removal of an orphan `allow` included.
- Stale or missing mirror denies panel writes and personal-data reads.
- End to end: the same command allowed and denied by role and by channel.
- A `public` request on another member, or on a role without the actor's own id, is denied.
- Self choice: a role above the bot, managed, `@everyone` or with a permission the member lacks is refused.
- Staff role change: a member at or above the actor is refused; a member above the bot is not, when the role is below it.
