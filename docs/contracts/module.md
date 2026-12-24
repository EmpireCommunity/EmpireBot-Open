# Contract: feature modules (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code.
Risk: High (permissions, bot output,
personal data). Decisions: OD-1 (every feature group is a module), OD-5, OD-7, OD-13, OD-17 (message content only where
needed), OD-19 (modules compose through packages), OD-35 (recent two-factor), OD-40 (servers outside the allow list). Discord facts checked 2026-12-08 with the `discord-dev` plugin.

Sections changed for the module system are **proposed** until the maintainers approve them ([README](README.md)).

## Manifest

Pure data plus data hooks, importable by any host. Host code is a separate export (`./<id>/bot`, `./<id>/web`).

```ts
defineModule({
  id: 'moderation',               // kebab-case, unique; downstream ids start with "x-"
  intents: [...],                 // gateway intents it needs
  botPermissions: [...],          // permissions its features need, for the install link and diagnostics
  settings: { version: 1, schema, defaults, upgrade, capability: 'moderation.configure', announce: ['logChannelId'], powerRoles: [], selfRoles: {} },
  capabilities: [{ key: 'moderation.ban', sensitive: true }, { key: 'moderation.configure', sensitive: false }],
  commands: [{ key: 'moderation.ban', capability: 'moderation.ban', cooldownSeconds: 3, defer: 'ephemeral' }],
  actions: [...],                 // action types it handles (jobs.md)
  queues: [{ name: 'moderation.expire', options }],   // pg-boss queues, created by migrate (jobs.md)
  events: { emits: [...], handles: [...] },
  data: { fields: [...], export, erase, purge, eraseGuild, expire? },   // mandatory; erase also gets the deletion time (data.md)
})
```

A command either names a `capability` or is declared `public: true`; omitting both, or giving both, is a boot error.
A capability named by a command or a component must be declared. `sensitive: true` is
mandatory for the cases listed in [permissions.md](permissions.md#actor-and-capability). `settings.announce` lists the
keys whose change is announced to staff, and a panel route declares whether its response holds data about people
([panel.md](panel.md#mirror-freshness)).

### Commands, components and intents

Implemented by the runtime today: `id`, `queues`, `intents`, `capabilities`, `commands`, `components` and
`defaultMemberPermissions`. The module system adds `botPermissions`, `settings`, `data` and `systemOrigins` (what each of
the module's own rules may do without a person: [permissions.md](permissions.md#actor-and-capability)). `actions` and `events`
arrive with their first producer ([jobs.md](jobs.md)).

| Part                       | Rule                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                       | kebab-case, at most 32 characters                                                                                                                                                                                                                                                                                                                                                                            |
| `intents`                  | names from a closed list in `bot-contracts`; `GuildPresences` is not on it                                                                                                                                                                                                                                                                                                                                   |
| Command `key`              | the module id, optionally followed by a group and a subcommand: at most 3 segments of 1 to 32 of `a-z 0-9 -`. A key is never both a command and a group. A slash command is `/<module id>`                                                                                                                                                                                                                   |
| Command `type`             | `chat` (default), `user` or `message`                                                                                                                                                                                                                                                                                                                                                                        |
| Command texts              | `<module>.commands.<rest of the key>.description`, with `.options.<name>.description` and `.choices.<value>`; `.name` renames in pt-BR. A user or message command takes its name from `.name` (English as the base), has no description, and the name is unique per type                                                                                                                                     |
| `options`                  | `string`, `integer`, `number`, `boolean`, `user`, `channel`, `role`; required ones first; `choices` or `autocomplete`; length and value ranges. The router checks every received value again                                                                                                                                                                                                                 |
| `defaultMemberPermissions` | on the manifest for `/<module id>`, and on a command only for `user` and `message`; never per subcommand                                                                                                                                                                                                                                                                                                     |
| `defer`                    | commands: `ephemeral` or `public`; components: `ephemeral` or `update`; absent when the handler answers at once or opens a modal                                                                                                                                                                                                                                                                             |
| `cooldownSeconds`          | commands only                                                                                                                                                                                                                                                                                                                                                                                                |
| `components`               | `{ action, type: 'button' \| 'select' \| 'modal', capability \| public, command?, defer?, fields? }`. A received interaction of another type is refused. `command` names the command whose channel rules and denies apply, and is **required with `public: true`** (without it, the boot fails). A modal declares its text inputs, and its texts are `<module>.components.<action>.title` and `.fields.<id>` |

### Settings and switches

- A module is **off** in a server until staff turn it on. The core is always on.
- Settings are read as: stored data, upgraded to the current version, validated. Stored data that does not validate
  fails that module's operation and shows in the diagnostics; it is never replaced by defaults.
  For the language of replies only, core settings that do not validate are ignored and logged, and the language falls
  back to Discord's: failing would silence the server. The stored row is not changed.
- Switches, settings and language are written by one service, with the actor's audit row in the same transaction and
  the expected `revision` where the table has one.
  The server language is the exception: a single choice that replaces what is stored (`PUT /locale` sends no revision).
- `settings.capability` is mandatory and is one of the module's own capabilities: it reads and writes the settings, in
  Discord and in the panel. It is `sensitive` when the settings decide who is punished or receives a role. The core's
  settings (server language) use `core.modules.manage`.
- `settings.powerRoles` (optional) lists the keys whose roles get **power or exemption** from them (`automod`: exempt
  roles). [Role contents](permissions.md#role-contents) reads them for every installed module, on or off, and saving them
  takes the server's permission revision lock ([permissions.md](permissions.md#changing-grants-and-command-rules)). A
  module that reads roles without declaring them does not pass review.
- `settings.selfRoles` (optional) maps a key to how members get its roles by themselves: `join`, `verification` or
  `panel`. A role added under it is checked for that way ([role contents](permissions.md#role-contents)) before it is
  saved, and [/bot permissions](permissions.md#changing-grants-and-command-rules) refuses it a capability. A key of
  `selfRoles` or `powerRoles` is top-level and holds a role id, a list of ids or null; any other shape is not read.
- `settings.schema` is an object schema. `settings.announce` (optional) lists top-level keys of it
  ([change alerts](jobs.md#change-alerts)); a change anywhere inside a listed key counts. A name the schema does not
  have, or a repeated one, fails the boot, as does a `capability` the module does not declare.

### Core commands

The core declares its commands like a module, with keys `core.*`, but its slash command is `/bot`. Its manifest is in
`bot-core`, its handlers in `bot-gateway`, and the bot factory always installs it.

| Command                                      | Capability                                                                                         |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `/bot data export`, `/bot data delete`       | public ([data.md](data.md#my-data))                                                                |
| `/bot preferences` (own language and gender) | public                                                                                             |
| `/bot setup` (assistant and diagnostics)     | `core.setup`                                                                                       |
| `/bot modules`, `/bot language`              | `core.modules.manage`                                                                              |
| `/bot permissions`, `/bot alerts`            | `core.permissions.manage`                                                                          |
| `/bot block`, `/bot unblock`                 | `core.members.block`                                                                               |
| `/bot unsuspend`                             | `core.permissions.manage`, server owner only ([moderation.md](moderation.md#limit-and-suspension)) |

Configuration inside Discord (F-120) covers what is in this table. Each module brings its own settings panel.
`/bot` has no `defaultMemberPermissions`: members use it, and staff without `Manage Server` must see it.

### Bot part

`{ moduleId, commands, autocomplete, components, modals }`: handlers by command key and by action, matching the
manifest exactly. A handler gets a narrow context and never a library object or the interaction token: `guildId`,
`channelId`, `requestId` (the interaction id, not its token), `actor`, `interaction` (roles, [permissions.md](permissions.md#where-roles-and-permissions-come-from)),
`locales: { member, guild }` and what was sent. It answers with i18n keys. Replies are **ephemeral unless asked
otherwise**; a public one uses the server language, and its visibility must match a declared `defer`. Parameters are
escaped by the context. Buttons are `{ action, shortId, labelKey, style }` and select menus `{ kind: 'string' | 'role' | 'channel', action,
shortId, placeholderKey, min?, max?, disabled? }`, each menu on its own row, five rows in all: the context builds the
`custom_id` with the id of the handler's own module. A `string` menu takes `options`, each `{ value, selected? }` with a
`labelKey` (and `params?`) or a `label` shown as it is; a `role` or `channel` menu takes `selected`, the ids chosen
when it opens, and a `channel` one `channelTypes`, the Discord types it offers. A reply uses the gender of the member who is answered, public ones included; a
message about someone else sets `gender` (`null` for neutral).

A message may also have `lines`: more keys with parameters in one message, where a parameter may have a maximum length
the renderer applies after escaping.

## Folder layout (enforced by lint)

In `packages/modules/src/<id>/`, `index.ts` is the manifest, `bot.ts` or `bot/` and `web.ts` or `web/` are the parts, and
every other file is shared. Parts import shared files; the manifest and shared files import no part; the parts do not
import each other. No source file sits directly in `packages/modules/src/`. A test of a part is named after it
(`bot.test.ts`) or lives in its folder.

## Boot checks (any failure stops the process)

Duplicate module id, command, capability, queue, namespace or `custom_id` prefix; a handler missing or without a
declaration; a command text missing in either language or over Discord's limits; an unknown permission name; missing
data declaration; invalid defaults; command limits exceeded (per application: 100 slash, 15 user and 15 message
commands; 25 options or subcommands per level; 8000 characters per command); downstream id without `x-`; a queue above the [retention limits](jobs.md#pg-boss-queues); in `bot`, a declared queue that
`migrate` has not created.

The id `core` is reserved for the manifest of the core itself, which declares its queues the same way; no module uses it,
nor the id `bot`, which names the core's slash command.

- An intent may depend on a host key: `MessageContent` is requested only with `MESSAGE_CONTENT_INTENT=true`
  ([messages.md](messages.md#intents-and-permissions)); without it the modules that use it say what they cannot do.
- A `systemOrigins` entry whose origin does not start with its module's id, or that names a capability no installed module
  declares, fails the boot ([permissions.md](permissions.md#system-origins)).
- **Intents** are the union of the **installed** modules and of the core manifest, which declares `Guilds` and
  `GuildMembers`. They are fixed at
  Identify, so a per-server switch never changes them. `MessageContent` is requested only if an installed module needs
  it. `GuildPresences` is never requested. `GuildMembers` and `MessageContent` are privileged.
- **Commands** are global, grouped with subcommands, guild context and guild install only (`contexts: [0]`,
  `integration_types: [0]`), and registered by a deploy step with dry run, never at boot.
- **Deploy** is `node apps/bot/dist/deploy.js` with `--guild <id>` (development) or `--global`, and `--apply` to change
  anything. It is a bulk overwrite: the dry run lists what would be created, changed and **removed** (every type that
  is not in the list; the Activity entry point command is sent back as it is). It compares only the fields it sends,
  with localizations, and overwrites only when something differs. A guild registration takes neither `contexts` nor
  `integration_types`. A server outside the allow list is refused.

## Interaction pipeline

Same order for commands, context menus, components, modals and autocomplete. The first refusal ends it, and every
refusal is ephemeral. An interaction without a server is refused.

1. The server is allowed (optional allow list in configuration, `ALLOWED_GUILD_IDS`). With a list, the bot refuses
   every interaction of a server outside it, **leaves the server, stores nothing** about it and logs only its id. It
   also leaves such a server when it joins one and after each new gateway session. An empty list means no list; an
   entry that is not an id stops the start (exit 78), so that a mistake never makes the bot leave servers. A failure to
   leave is logged and the server keeps being refused.
2. The member is not blocked from the bot. Only the core's member data commands and their components skip this step
   ([which ones](permissions.md#command-rules)).
3. The module is enabled in this server. If not: an ephemeral "turned off" notice, and nothing runs.
4. Permission check: `authorize` with the manifest's `capability` or `public`, the command and the channel: command
   rules, denies, grants and recent two-factor for sensitive capabilities. **The router names no `target`**: it cannot
   know that a command acts on someone, so this step checks **neither hierarchy nor role contents**
   ([permissions.md](permissions.md)).
5. [Cooldown](permissions.md#cooldown). The port receives the channel, the thread parent and the actor's roles.
6. Input validation, then the handler.

- Steps 2 to 5 share a deadline of 2 s. A check that fails or does not answer in time refuses with the generic error.
  A blocked member gets no response at all. `authorize` is called for public commands too.
- Autocomplete refusals answer with an empty list, and cooldown does not apply to it.
- The deferred response is sent only after step 6 has accepted the input, so a refusal never comes out public. An error
  after a public defer deletes the placeholder and follows up in private.
- Discord needs the first response within 3 s: handlers that may be slow declare `defer`; a handler that opens a modal
  cannot defer; autocomplete cannot defer. Follow-ups use the interaction token for at most 15 minutes. The token stays
  in memory: never stored, logged or sent to another process.
- `custom_id` is `<module>:v1:<action>:<short id>`, at most 100 characters (`action`: 1 to 32 of `a-z 0-9 -`;
  `short id`: 1 to 30 of `A-Z a-z 0-9 _ -`), **untrusted input**: parsed strictly, state loaded from the database, and
  every click authorized again for the member who clicked. Logs carry its module and action, never the short id or the
  whole value.
- Errors reach the member as a generic ephemeral message with a reference id. Missing permission or access (50013, 50001) is explained, not retried.

## Events, jobs and output

- Gateway events and scheduled jobs of a module run only for servers where it is enabled.
- Modules talk through domain events (outbox table) or `bot-domain` services, never by importing each other.
- The client default is `allowedMentions: { parse: [] }`; a mention needs an explicit option and the author's own
  right to use it. Text from members or external sources is escaped.
- Link previews are suppressed **per message**: every message suppresses them unless it carries embeds the bot built, and
  such a message holds no member or external text outside the embed.
- A reply may carry files. In F0 only the member data export uses it.
- Handlers parse and reply; services take plain values and receive an `actor`; only `bot-db` writes SQL.
- A service that acts on a member or a role calls `authorize` **again, before the change**, with `target` and with the
  `channelId` and `interaction` of the handler context. Without `target` no hierarchy is checked.
- Every user-facing string comes from the module's i18n namespace, in both languages.
- Logs carry ids and event types only: no message content, names or interaction tokens.

## Message events

A bot part may handle message events ([messages.md](messages.md#path-of-a-message-event)), declaring one **stage**:
`guard` (may remove the message), `record` or `consume` (not run when the guard acted). Stages run in that order, so no
module imports or names another. A handler gets only the fields its stage may read, and runs only where its module is on.
At most one installed module is `guard` and one `record`; a second one, or a message handler without `GuildMessages`,
stops the boot.

## Turning a module off

Commands answer with the notice, events and jobs stop, data stays until deleted. "My data" hooks and retention purge
**keep running** for every installed module, enabled or not. The recovery, expiry of temporary bans, reconciliation
and purge of [moderation](moderation.md) also run where it is off, and so does the expiry of temporary roles
([joining-roles.md](joining-roles.md#temporary-roles)).

## Member events

A bot part may declare `members`; its handlers run where its module is on, with the events that come with
`GuildMembers`. An event is a hint: what matters is decided by the member read from the mirror or from Discord.

| Handler                      | Is told, after the mirror wrote it                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `arrived(guildId, arrivals)` | members first seen or past screening: `userId`, `joinedAt`, `pending`, `bot` and `kind`    |
| `left(guildId, departure)`   | a member the mirror had who left: `userId`, `bot`, `pending` as last known, and `username` |
| `rolesChanged(guildId)`      | a role was made or changed, or the server was read again                                   |
| `stop()`                     | the process is ending                                                                      |

`kind` is `joined` (a membership not seen before), `screened` (screening ended) or `learned` (a member who was there
already, whose screening state the mirror did not know: **not a newcomer**). `username` is the account name from the
leave event, never a display name or nickname, and neither it nor `bot` is stored. A leave that happens while the bot is
not connected tells no handler.

## Sample module

It exists to exercise the module system: a public command, a command with a non-sensitive capability and a table with
member data. Its migrations are a series of their own, `sample`, run by this repository's `migrate` app and never part
of `shared`. It stays installed until the first real module: the change that installs that module removes it from the
installed list. While it is installed, global command registration is refused.

[Moderation](moderation.md) is that module. The sample module's member data (`sampleData`) **stays installed**, in a
manifest that declares nothing else, so that what is in its table is still exported, erased and purged, and a server
that used it can still be removed. No command of the sample module is installed, so global registration is accepted,
and a manifest that only holds data about people is not listed as a module a server can turn on.

## Sensitive surfaces (T-23)

| Id   | Surface                                                                          |
| ---- | -------------------------------------------------------------------------------- |
| MD-1 | Pipeline order and any path that reaches a handler without it                    |
| MD-2 | `custom_id`, modal fields, options and autocomplete as attacker-controlled input |
| MD-3 | Bot output built from member or external text (mentions, links, embeds)          |
| MD-4 | A module loaded in a process runs with all that process can reach                |

## Test plan (risk paths)

- Each pipeline step refuses and the handler is not called; events and jobs of a disabled module do nothing.
- Each service that acts on a member or a role is refused by hierarchy, through the real `authorize`.
- A tampered or foreign `custom_id` and a click by another member are refused.
- Every boot check fails the boot.
- User text with `@everyone`, role and user mentions notifies nobody.
