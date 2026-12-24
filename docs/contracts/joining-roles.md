# Contract: joining and roles

Status: **proposed**. Risk: High (role grants, personal data, bot output). Features F-029 to F-031 and F-033 to F-035.
Decisions: OD-25 (never `Administrator`), OD-35 (recent two-factor for role grants), OD-61 (minimal scope; this comes
after). Discord facts checked 2026-12-24.

It adds two modules, **`roles`** and **`welcome`**, both off until turned on. Everything else follows
[module.md](module.md), [permissions.md](permissions.md), [data.md](data.md), [jobs.md](jobs.md) and
[runtime.md](runtime.md).

## Slices

| Slice | What | Why in this order |
|---|---|---|
| **1, joining** | role on join (F-031), button verification (F-029), welcome and farewell text (F-030) | what a new member meets; it builds the role check the rest uses |
| 2, choosing | role panels with buttons or menus (F-033) | Community servers already have this in Discord |
| 3, staff | staff give and remove roles (F-035), temporary roles (F-034) | staff can do the permanent part in Discord today |

Waits, in no slice: images and embeds, a greeting at a first message, direct messages to who joins, kick after a failed
or ignored verification (a mass kick needs its own design), captcha, reaction roles, giving roles back to who returns.

## What Discord does without a bot

Each screen says so, so that a server uses the native feature when it is enough.

| Feature | Discord | Why the bot still does it |
|---|---|---|
| Verification | a server verification level (verified e-mail; account older than 5 minutes; member for 10 minutes); in Community servers, rules screening | works on any server, gives a role that channels can require, and can ask for an older account |
| Role on join | none: onboarding gives roles for answers | the whole feature |
| Welcome and farewell | join messages with fixed text in the system channel; a welcome screen in Community servers | the server's own text, and a farewell |
| Rules | rules screening | **not built** |
| Choosing roles | in Community servers, onboarding questions and Channels & Roles | works on any server, and a panel in a chosen channel |
| Giving a role, staff | anyone with `Manage Roles` | without handing out `Manage Roles`, with a reason in the audit log, and with an end |

## Features, smallest useful form

| Command or event | Capability | What it does |
|---|---|---|
| `/roles settings` | `roles.configure` | join roles (at most 3); verification role, channel and minimum account age (none, 1, 7, 30 days); slice 2: panels |
| `/welcome settings` | `welcome.configure` | welcome channel and text, farewell channel and text |
| member joins | | gets the join roles; is welcomed |
| `/roles verify` and the button | public | gives the verification role |
| `/roles pick` and panels (slice 2) | public | the member chooses among the roles of a panel |
| `/roles add`, `/roles remove` (slice 3) | `roles.assign` | `user`, `role`, `reason`, and for `add` [`duration`: 1 hour, 1 day, 1 week, 30 days, 90 days] |

All three capabilities are **sensitive**. Replies are ephemeral.

- **Join roles** wait for rules screening: none while the member is `pending`, given when that ends. A join found by the
  synchronization after a gap counts too, when it is at most 24 hours old and later than the setting. Members already
  known are never given a join role again, so one that staff removed stays removed.
- **Verification** is a button on a message the bot posts. A member who is `pending`, timed out or with an account
  younger than the minimum is told why. **A button keeps out careless automated accounts, not a script written to press
  it**: screening and the verification level are the stronger gates. One role cannot be both a join role and the
  verification role, which would skip the verification.
- **Panels:** a message with up to 5 buttons or a menu of up to 25 roles; optionally **one role at a time**, where
  choosing removes the panel's others. Choosing again removes. At most 10 panels per server.
- **Temporary role:** removed at its end by the job `roles.expire`, every 5 minutes, also while the module is off and
  after a restart. It only removes. A member update that no longer shows the role closes the record; `add` without
  `duration` makes the role permanent, and with it moves the end. A removal that fails is tried again, and staff are
  told when it is an hour late.

## Which role may be given

**The rule: no role that the bot gives by itself, or that members choose, holds a dangerous permission or a granted
capability.** It is checked when the role is configured **and again at every grant**, because roles change later.
Every grant goes through `authorize` with the role and the member as target: join roles and expiry as `system`
(`roles.join`, `roles.expiry`, capability `roles.assign`), verification and panels as the member's own `public` request.

| How it is given | Row of [role contents](permissions.md#role-contents) | Capability grants |
|---|---|---|
| Staff, permanent or temporary | staff: only what the actor holds | the actor holds every capability the role is granted |
| Verification | verification: nothing dangerous; beyond the member's own, only viewing and speaking | **none** |
| Panel | chosen by the member: nothing dangerous, no server-wide permission the member lacks | **none** |
| Join role | bot rule: nothing dangerous | **none** |

- "Capability grant" is any `allow` of a [capability](permissions.md#actor-and-capability) to that role, sensitive or
  not. Discord knows nothing of them, so a role with no permission at all can still carry power in the bot.
- The other rules of [hierarchy](permissions.md#hierarchy-actions-on-a-member-or-a-role) apply: below the bot's highest
  role, not `@everyone`, not managed by an integration; a mirror that is not fresh denies.
- **Configuring** needs `roles.configure`, and for each role the actor must also pass the staff row: nobody offers a role
  they could not give. The screen lists the channels each role opens, since a role that only opens a channel is allowed,
  a private one included.
- **The other direction:** `/bot permissions` refuses to grant a capability to a role that is a join, verification or
  panel role. Both writes check under the server's permission revision lock, so they cannot cross.
- **A configured role that turns unsafe** in Discord (a permission, or a channel overwrite) is no longer given, and staff
  are told once on the route of the [change alerts](jobs.md#change-alerts). Who already holds it keeps it: the bot strips
  nobody in bulk. Staff remove the permission or the role.
- Channels the bot cannot view hide their overwrites, so those are not checked; the screen says so.
- Roles that another module gives, such as a supporter role, must be refused by that module's contract: this one cannot
  know them yet.

**Removing:** a member removing a panel role from themselves, and the end of a temporary role, need only the role to be
below the bot: taking a role away is safe even when giving it no longer is. Staff removal is checked like giving.

Each change adds or removes **one role** (never the member's whole list), with an audit log reason: `on join`,
`verification`, `chosen`, `expired`, or the staff member's id and reason.

## Buttons and menus

`custom_id` follows [module.md](module.md#interaction-pipeline); the panel and its roles are read from the settings at
each click, so **a restart changes nothing**. A click is accepted only when the panel exists in that server, is on the
message the bot posted and the role is in its set; anything else answers "no longer offered". Every click is authorized
for who clicked. One role change at a time per member: a second click answers "in progress". A public component names
its command (`roles.verify`, `roles.pick`), so that the command's channel rules and denies apply.

## Members under punishment

| Member | Verification and panels | Join roles | Welcome |
|---|---|---|---|
| Timed out | refused | given: the timeout still leaves only viewing | yes |
| Blocked from the bot | no answer, as every command: staff give the role in Discord | given: the block is from the bot, not the server | no |
| Banned | not a member | | |

A role change never adds or lifts a timeout. **Punishments are timeouts and bans, never roles**: a restriction made of a
role is lost by leaving.

## Coming back

**No role is given back.** A member who returns gets the join roles and verifies again. The mirrored roles are deleted on
leaving, as today: keeping them would be personal data with no need, and a role may have gained power since. A temporary
role open when its member leaves is closed, and is not given back. Bans, timeouts, cases and the account link follow
their own contracts.

## Welcome text

Text written by staff (1 to 1000 characters), shown to everyone in the channel.

| Variable | In | Is |
|---|---|---|
| `{member}` | welcome | a mention of who joined |
| `{username}` | farewell | the Discord username, escaped |
| `{server}`, `{count}` | both | server name; member count |

- **Only the welcomed members can be pinged:** `allowedMentions: { parse: [], users: [their ids] }`. `@everyone`,
  `@here`, role and other user mentions in the text notify nobody.
- **Never a display name or nickname**: free member text could publish an invite or a mention through the bot.
- Links in the staff text stay links, without previews. Writing it needs `welcome.configure`, recent two-factor, and is
  announced to staff.
- Welcome is sent after screening. A message stays in Discord: an erase does not remove it.

## Bursts and rate limits

| What | Bound |
|---|---|
| Role work on join | a queue per server of 1,000 (5,000 in all), one at a time per server; the library waits on rate limits |
| A full queue | dropped and **counted**; staff are told how many got no join role, at most once in 10 minutes |
| Welcome and farewell | at most one message per channel every 10 s, naming up to 10 and counting the rest |
| Clicks | one change at a time per member |

Queues live in memory. A join dropped or missed for longer than 24 hours is not repaired: the member verifies, or staff
give the role. **In a raid a join role lets in whoever joins**: screening, verification or turning the module off are
the answer, until anti-raid exists.

## Stored data

Settings hold role ids, channel ids and staff text, never member ids. **No record of who verified or chose what**: the
mirror already holds each member's current roles.

| Data | Purpose | Retention | On erase |
|---|---|---|---|
| `member.pending` (new mirror column) | to see screening end, also across a restart | as the [member row](data.md#tables-of-f0) | deleted |
| `temporary_role` (slice 3): server, member, role, given by, end, closed | to remove the role on time | until a day after it is closed | **kept while open**, so that erasing does not make a role permanent; the giver is removed |
| `audit_event`: staff grants and removals, and each temporary role that ends | accountability | 1 year | pseudonymized |

"My data" exports the member's temporary roles (role, end) with no staff id. A removed server loses all of it. No
message content, name or reason is stored in these tables.

## Permissions and intents

No new intent: joins and leaves come with `GuildMembers`, already required. No reactions, no message content.

**New bot permission: `ManageRoles`** (and `ViewChannel`, `SendMessages` where it posts). It is the most powerful one the
bot asks:

- with it, the bot can give any role **below its own highest**, and it also lets an app edit channel permissions. A stolen
  token or a flaw reaches that far. **Put the bot's role just above the roles it gives and below every staff role**: the
  setup screen warns when a role below the bot's holds a dangerous permission or a capability.
- in a server that requires two-factor for moderation, Discord requires it on the bot owner's account.
- the bot still never holds `Administrator`.

## Changes this makes elsewhere

| Where | Change |
|---|---|
| [permissions.md](permissions.md) | role contents read capability grants; the service marks a request as verification; self removal and expiry are not checked by contents; `/bot permissions` refuses a grant to a join, verification or panel role |
| [module.md](module.md) | modules receive member join, update and leave; the expiry of `roles` also runs where it is off |
| [data.md](data.md) | `member.pending`; `temporary_role` |
| [runtime.md](runtime.md) | grants on `temporary_role` for `bot` |
| [jobs.md](jobs.md#scheduled-work) | queue `roles.expire` |

## Discord facts used

| Fact | Page under docs.discord.com/developers |
|---|---|
| Add and remove one role: `MANAGE_ROLES`, audit log reason | `resources/guild#add-guild-member-role`, `#remove-guild-member-role` |
| A bot grants roles below its highest role | `topics/permissions#permission-hierarchy` |
| "Manage Permissions" is `MANAGE_ROLES` | `topics/permissions#permissions-bitwise-permission-flags` |
| With server-wide 2FA, elevated permissions need 2FA on the bot owner's account | `topics/oauth2#two-factor-authentication-requirement` |
| A timed out member keeps only `VIEW_CHANNEL` and `READ_MESSAGE_HISTORY` | `topics/permissions#permissions-for-timed-out-members` |
| `pending` until rules screening is passed; join then update events | `resources/guild#membership-screening-object` |
| Verification levels | `resources/guild#guild-object-verification-level` |
| Onboarding prompts, roles by option, Channels & Roles | `resources/guild#guild-onboarding-object` |
| Member add, update, remove need `GUILD_MEMBERS` | `events/gateway-events#guild-member-add` |
| A menu has at most 25 options; `custom_id` 1 to 100 characters | `components/reference#string-select` |
| A username cannot contain `@`, `#`, `:` or `discord` | `resources/user#usernames-and-nicknames` |

Not stated on those pages, to confirm on a test server: whether giving a role to a `pending` member ends the screening
(the bot gives none either way), and whether a timed out member can press a button.
