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
| `/roles settings` | `roles.configure` | join roles (at most 3); verification role, channel and minimum account age (none, 1, 7, 30 days); raid pause (on); slice 2: panels |
| `/welcome settings` | `welcome.configure` | welcome channel and text, farewell channel and text |
| member joins | | gets the join roles; is welcomed |
| `/roles verify` and the button | public | gives the verification role |
| `/roles pick` and panels (slice 2) | public | the member chooses among the roles of a panel |
| `/roles add`, `/roles remove` (slice 3) | `roles.assign` | `user`, `role`, `reason`, and for `add` [`duration`: 1 hour, 1 day, 1 week, 30 days, 90 days] |

All three capabilities are **sensitive**. Replies are ephemeral.

- **Join roles** wait for rules screening: none while the member is `pending`, given when that ends; **an unknown `pending`
  counts as pending**. A join found by the synchronization after a gap counts too, when it is at most 24 hours old and
  later than the setting. **Screening ends only when a stored `true` becomes `false`**: from unknown to `false` gives
  nothing, except for such a recent join. Members already known are never given a join role again, so one that staff removed stays
  removed.
- **Raid pause** (a setting, on by default): after 50 joins in 1 minute no join role is given for 10 minutes and staff are
  told. Who would have got one in that time gets none: they verify, or staff give it. Until anti-raid exists, a join role
  opens the door by itself.
- **Verification** is a button on a message the bot posts. A member who is `pending`, timed out or with an account
  younger than the minimum is told why. **A button keeps out careless automated accounts, not a script written to press
  it**: screening and the verification level are the stronger gates. The verification role is **no join role and is in no
  panel**, checked when either is saved and at the click: otherwise it would be had without the verification.
- **Panels:** a message with up to 5 buttons or a menu of up to 25 roles; optionally **one role at a time**, where
  choosing removes the panel's others first and then adds, and adds nothing if a removal is refused. Choosing again
  removes. A `pending` member is refused here too. At most 10 panels per server.

## Temporary roles

- **The record is written before the call**, as `pending`, and becomes `active` on the answer; a refused call closes it.
  On a record already open, `add` with a duration moves the end, and without one makes the role permanent and closes it.
- **An event only makes a candidate:** a record closes only when the member, **read from Discord**, does not have the role
  or is gone. An unknown result keeps it open. At start and at each run, a record `pending` for over 1 minute is settled by
  reading the member: with the role, `active`; without it, closed.
- **The job** `roles.expire` runs every 5 minutes, also while the module is off and after a restart. It only removes, with
  the limits of [temporary bans](moderation.md#temporary-bans): each call aborted after 10 s, at most 20 records of a
  server before the others are served, those that failed last go last. There is no last attempt; staff are told when an
  end is 1 hour late.
- A removal at its end needs only the role below the bot's, **whoever the member is, the owner included**
  ([removing](permissions.md#hierarchy-actions-on-a-member-or-a-role)).

## Staff changes

At most **30 role changes per staff member in 10 minutes** in a server; past it the request is refused and staff are told
once per window, on the route of the [change alerts](jobs.md#change-alerts). They are counted in the process before the call, so parallel commands cannot pass the limit; a restart
starts the count again.

## Which role may be given

**The rule: no role that the bot gives by itself, or that members choose, holds a dangerous permission, a granted
capability or power from a module's settings.** It is checked when the role is configured **and again at every grant**,
because roles change later. Every change goes through `authorize` with the role, the member and `change`: join roles and
expiry as `system` (`roles.join`, `roles.expiry`, [origins](permissions.md#system-origins)), verification and panels as
the member's own `public` request. A queued change is authorized **when it leaves the queue**, right before the call,
which is aborted after 10 s.

What each way requires is in [role contents](permissions.md#role-contents): for join, verification and panel roles,
nothing dangerous, **no capability grant** (sensitive or not) and no [`powerRoles`](module.md#settings-and-switches)
setting, such as an exemption from [automod](messages.md); for staff, only what the actor holds, channel access included.

- The other rules of [hierarchy](permissions.md#hierarchy-actions-on-a-member-or-a-role) apply: below the bot's highest
  role, not `@everyone`, not managed by an integration; a mirror that is not fresh denies.
- **Configuring** needs `roles.configure`, and for each role the actor must also pass the staff row: nobody offers a role
  they could not give, or one that opens a channel they cannot see. The screen lists the channels each role opens. An
  entry left unchanged is not checked against who saves the rest; moving a role between uses is a new entry. **In panels
  an entry is a role in one panel and its channel:** a role new to a panel, even one that another panel offers, and every
  role of a panel given another channel are asked as if offered anew. Every key staff choose of both modules' settings is
  announced to staff, a lower account age included; what the bot writes (the ids of its messages, what each panel message
  offers, `panelRoleIds` and since when the join roles apply) is not. The `roles` settings are written only through
  `RoleSetup`, which checks the channel and keeps those.
- **A panel role carries only permissions that `@everyone` has**, so that no member is refused at the click what was
  offered; saving one that carries another is refused and names it.
- **A panel role never restricts:** a role with a `deny` grant, a `deny` command rule or an overwrite that denies cannot
  be offered, and a member removing a role from themselves is checked again.
- **The other direction:** `/bot permissions` and the settings that give power refuse these roles
  ([permissions.md](permissions.md#changing-grants-and-command-rules)).
- **A configured role that turns unsafe** in Discord (a permission, or a channel overwrite) is no longer given, and staff
  are told once on the route of the [change alerts](jobs.md#change-alerts), and again only if it was given in between, a
  day after they were last told. Who already holds it keeps it: the bot strips nobody in bulk. Staff remove the permission or the role.
- Roles that another module gives, such as a supporter role, must be refused by that module's contract: this one cannot
  know them yet.

**Removing:** a member removing a panel role from themselves, and the end of a temporary role, need the role to be below
the bot's, and for the member that it restricts nothing. Staff removal is checked like giving.

Each change adds or removes **one role** (never the member's whole list), with an audit log reason: `on join`,
`verification`, `chosen`, `expired`, or the staff member's id and reason.

## Buttons and menus

`custom_id` follows [module.md](module.md#interaction-pipeline); the panel and its roles are read from the settings at
each click, so **a restart changes nothing**. A click is accepted only when the panel exists in that server, is on the
message the bot posted and the role is both in that message and still in the panel; anything else answers "no longer
offered". Every click is authorized
for who clicked. One role change at a time per member: a second click answers "in progress". A public component names
its command (`roles.verify`, `roles.pick`), so that the command's channel rules and denies apply.

**Limits of a member**, both counted in the process and checked before anything is read, both answered in private with no
alert to staff: a panel or verification button or menu once every 2 seconds
([component cooldown](permissions.md#cooldown)), and at most 10 role changes by their own choice (verification and panels,
each add or removal sent to Discord) in 5 minutes. A switch in an exclusive panel that would pass the 10 is refused
whole; one larger than 10 by itself goes through for who made no other change. The first limit answers before the block
check, so a blocked member who presses twice gets it.

**Settings and posting.** A panel has a channel, up to 25 roles, a button or menu form (more than 5 roles is always a
menu) and whether it gives one role at a time. It is set up from `/roles settings` and posted by the bot, with role names
as labels and mentions that notify nobody. **What is posted is what is offered**, in the message and in `/roles pick`: the
bot keeps with the message id the roles, the form and whether it is one at a time, offers of those roles only the ones
still in the panel, and draws the message only from them. A change does not edit a posted message: post again; the screen
says which panels have changes not posted. A panel moved to another channel or deleted no longer answers. A save made
while a panel is posted keeps the message if the channel and the roles are the same, and otherwise the bot deletes it.
The roles of all panels are listed beside them in the settings (`panelRoleIds`), by which they are checked and announced
like every role that members get by themselves. A role that restricts is refused both when offered and at the click,
taken on or off.

A menu takes one role per use and is drawn again after a change. After a refusal the posted message is left as it is and
the answer carries a menu to choose again. An exclusive panel also takes off a role of its own that the member got by
hand or from another panel. Before the first removal the bot asks whether every removal and the new role would be given;
if a later call then fails, the member is told that a role is gone. What the member holds is read from Discord at each
choice, since a click still says what they had before a change of a moment ago. `/roles pick` offers, in a reply only the
member sees, the **posted** panels in channels the member can view.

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

Text written by staff (1 to 1000 characters), shown to everyone in the channel. The actor who chooses a channel, for
these texts, the verification message or a panel, must hold `ViewChannel` and `SendMessages` **in it**, read from Discord.

| Variable | In | Is |
|---|---|---|
| `{member}` | welcome | a mention of who joined |
| `{username}` | farewell | the Discord username, escaped |
| `{server}`, `{count}` | both | server name, escaped like `{username}`; member count |

- **Only the welcomed members can be pinged:** `allowedMentions: { parse: [], users: [their ids] }`. `@everyone`,
  `@here`, role and other user mentions in the text notify nobody. The bot posts these texts through `BotApp.postText`,
  which pings only the ids it is given, each once, suppresses link previews and cuts at 2000.
- **A text is written for a chosen channel**: without one it is refused. A channel taken away keeps its text, and the
  settings screen shows each text whole, so that who chooses a channel sees what will be posted there; one that does not
  fit is named with its length and opens whole in the modal. A modal is refused when the settings changed since it
  opened. The welcome settings are written only through `WelcomeSetup`, which holds these checks.
- **Never a display name or nickname**: free member text could publish an invite or a mention through the bot. **Bots are
  neither welcomed nor named**: their names are free text too.
- The message is cut before 2000 characters, never inside an escape.
- A masked link (`[text](address)`) is refused; a plain address stays a link, without previews, also one in the server
  name, which `{server}` repeats and the server's administrators set. Writing it needs `welcome.configure`, recent
  two-factor, and is announced to staff. Removing a text or a channel asks for no right in the channel.
- Welcome is sent after screening, and only for who has just arrived: a join told more than 24 hours late is not
  welcomed, nor is a screening that the member list shows to have ended on such a join, nor a member whose screening state
  was only now learned (`learned`). Screening that ends while the bot watches has no age limit, except what is held while the member list is read.
- **The farewell names whoever leaves, kicked and banned members too**; not who is still on the screening or is blocked
  from the bot.
- A member is welcomed, and named in a farewell, once in 10 minutes.
- What waits to be posted is lost on a restart, and a leave while the bot is not connected gets no farewell. A message
  stays in Discord: an erase does not remove it.

## Bursts and rate limits

| What | Bound |
|---|---|
| Role work on join | a queue per server of 1,000 (5,000 in all), one at a time per server; the library waits on rate limits |
| A full queue | dropped and **counted**; staff are told how many got no join role, at most once in 10 minutes |
| A role call Discord refuses | none in that server for 10 minutes; staff are told once; who waits for a join role keeps waiting |
| Welcome and farewell | at most one message per channel every 10 s, naming up to 10 and counting the rest; after Discord refuses one (no access, no channel), that channel waits 10 minutes and staff are told once; another failure is only logged. Of one batch of arrivals 100 are looked up, the rest only counted |
| Clicks | one change at a time per member; a button or menu every 2 s; 10 changes of their own in 5 minutes |

Queues live in memory. A restart loses the joins that wait, those held for the member list and the raid pause, however
recent. A join dropped, lost so or missed for longer than 24 hours is not repaired: the member verifies, or staff give
the role. While the server cannot be judged (the mirror is not up to date, or a check fails), its queue waits and tries
again; a member who waits so for 10 minutes is dropped and counted. A join role that was deleted is skipped, the others
are given, and staff are told once. **In a raid a join role lets in whoever joins**: screening, verification or turning
the module off are the answer, until anti-raid exists.

## Stored data

Settings hold role ids, channel ids, the ids of the messages the bot posted for verification and for each panel, what each
panel message offers, and staff text, never member ids. **No record of who verified or chose what**: the
mirror already holds each member's current roles.

| Data | Purpose | Retention | On erase |
|---|---|---|---|
| `member.pending` (new mirror column) | to see screening end, also across a restart | as the [member row](data.md#tables-of-f0) | kept while the member is in the server, as the id and roles are; deleted with the row |
| `temporary_role` (slice 3): server, member, role, given by, end, state `pending`, `active` or closed | to remove the role on time | until a day after it is closed | **kept while open**, so that erasing does not make a role permanent; the giver is removed |
| `audit_event`: staff grants and removals, and each temporary role that ends | accountability | 1 year | pseudonymized |

"My data" exports the member's temporary roles (role, end) with no staff id. A removed server loses all of it. No
message content, name or reason is stored in these tables.

## Permissions and intents

No new intent: joins and leaves come with `GuildMembers`, already required. No reactions, no message content.

**New bot permission: `ManageRoles`** (and `ViewChannel`, `SendMessages` where it posts). It is the most powerful one the
bot asks:

- with it, the bot can give any role **below its own highest**, and it also lets an app edit channel permissions. A stolen
  token or a flaw reaches that far: every role below the bot's, and channel permissions. The host's guide says so. **Put
  the bot's role just above the roles it gives and below every [staff role](permissions.md#staff-roles)**. The setup
  screen warns otherwise, and it is checked again when roles change: staff are told once (again after a restart) when a
  role below the bot's becomes a staff role.
- in a server that requires two-factor for moderation, Discord requires it on the bot owner's account.
- the bot still never holds `Administrator`.

## What remains

- Other bots, and Discord's own command permissions, give power to roles that this bot cannot see.
- A channel overwrite that only opens a channel, added after a role was offered, does not make it unsafe: it opens that
  channel to whoever can choose the role.
- A role given by hand while a temporary one is open is removed at its end.
- Discord leaves out the channels that the bot cannot view, so giving a role by hand does not check them: a staff
  member can give a role that opens a channel hidden from both.
- Only the channels where an overwrite allows the role are compared. A role with `View Channel` for the whole server,
  where `@everyone` has none, opens a channel that denies the staff member's own role.
- Discord's own AutoMod has exempt roles, which this bot does not read: a role with no permission can carry that.
- Verification protects nothing where `@everyone` already sees the channels; the screen says so.
- The raid pause counts joins, not ends of the rules screening: in a server with screening, accounts that joined before
  and accept the rules after the pause get the join roles.

## Changes this makes elsewhere

Written into the contracts that own them:

| Where | What is there |
|---|---|
| [permissions.md](permissions.md#role-contents) | role contents with grants, `powerRoles`, channel access and unknown bits; [removing](permissions.md#hierarchy-actions-on-a-member-or-a-role); `change`; the origins `roles.join` and `roles.expiry`; grants refused for self-given roles |
| [module.md](module.md#settings-and-switches) | `settings.powerRoles`; member events; the expiry runs where the module is off |
| [messages.md](messages.md#settings) | `automod` declares its exempt roles |
| [data.md](data.md#tables-of-joining-and-roles) | `member.pending`, `temporary_role` |
| [runtime.md](runtime.md#database-roles) | grants on `temporary_role` |
| [jobs.md](jobs.md#scheduled-work) | queue `roles.expire` |

## Discord facts used

| Fact | Page under docs.discord.com/developers |
|---|---|
| Add and remove one role: `MANAGE_ROLES`, audit log reason | `resources/guild#add-guild-member-role`, `#remove-guild-member-role` |
| A bot grants roles below its highest role | `topics/permissions#permission-hierarchy` |
| A member's permissions in a channel come from role and member overwrites | `topics/permissions#permission-overwrites` |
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
