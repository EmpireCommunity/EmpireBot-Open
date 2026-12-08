# Contract: feature modules (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code.
Risk: High (permissions, bot output,
personal data). Decisions: OD-1 (every feature group is a module), OD-5, OD-7, OD-13, OD-17 (message content only where
needed), OD-19 (modules compose through packages), OD-35 (recent two-factor), OD-40 (servers outside the allow list). Discord facts checked 2026-12-08 with the `discord-dev` plugin.

## Manifest

Pure data plus data hooks, importable by any host. Host code is a separate export (`./<id>/bot`, `./<id>/web`).

```ts
defineModule({
  id: 'moderation',               // kebab-case, unique; downstream ids start with "x-"
  intents: [...],                 // gateway intents it needs
  botPermissions: [...],          // permissions its features need, for the install link and diagnostics
  settings: { version: 1, schema, defaults, upgrade },
  capabilities: [{ key: 'moderation.ban', sensitive: true }],
  commands: [{ key: 'moderation.ban', capability: 'moderation.ban', cooldownSeconds: 3, defer: 'ephemeral' }],
  actions: [...],                 // action types it handles (jobs.md)
  queues: [{ name: 'moderation.expire', options }],   // pg-boss queues, created by migrate (jobs.md)
  events: { emits: [...], handles: [...] },
  data: { fields: [...], export, erase, purge, eraseGuild },   // mandatory (data.md)
})
```

A command either names a `capability` or is declared `public: true`; omitting both is a boot error. `sensitive: true` is
mandatory for the cases listed in [permissions.md](permissions.md#actor-and-capability). A settings schema marks the keys
whose change is announced to staff, and a panel route declares whether its response holds data about people
([panel.md](panel.md#mirror-freshness)).

## Folder layout (enforced by lint)

In `packages/modules/src/<id>/`, `index.ts` is the manifest, `bot.ts` or `bot/` and `web.ts` or `web/` are the parts, and
every other file is shared. Parts import shared files; the manifest and shared files import no part; the parts do not
import each other. No source file sits directly in `packages/modules/src/`. A test of a part is named after it
(`bot.test.ts`) or lives in its folder.

## Boot checks (any failure stops the process)

Duplicate module id, command, capability, queue, namespace or `custom_id` prefix; missing data declaration; invalid
defaults; command limits exceeded (per application: 100 slash, 15 user and 15 message commands; 8000 characters per command);
downstream id without `x-`; a queue above the [retention limits](jobs.md#pg-boss-queues); in `bot`, a declared queue that
`migrate` has not created.

The id `core` is reserved for the manifest of the core itself, which declares its queues the same way; no module uses it.

- **Intents** are the union of the **installed** modules plus `Guilds` and `GuildMembers` (core). They are fixed at
  Identify, so a per-server switch never changes them. `MessageContent` is requested only if an installed module needs
  it. `GuildPresences` is never requested. `GuildMembers` and `MessageContent` are privileged.
- **Commands** are global, grouped with subcommands, guild context and guild install only (`contexts: [0]`,
  `integration_types: [0]`), and registered by a deploy step with dry run, never at boot.

## Interaction pipeline

Same order for commands, context menus, components, modals and autocomplete. The first refusal ends it.

1. The server is allowed (optional allow list in configuration). With a list, the bot refuses every interaction of a
   server outside it, **leaves the server, stores nothing** about it and logs only its id.
2. The member is not blocked from the bot.
3. The module is enabled in this server. If not: an ephemeral "turned off" notice, and nothing runs.
4. Permission check, recent two-factor for sensitive capabilities and, for actions on a member or role, hierarchy and
   role contents ([permissions.md](permissions.md)).
5. Cooldown.
6. Input validation, then the handler.

- Discord needs the first response within 3 s: handlers that may be slow declare `defer`; a handler that opens a modal
  cannot defer; autocomplete cannot defer. Follow-ups use the interaction token for at most 15 minutes. The token stays
  in memory: never stored, logged or sent to another process.
- `custom_id` is `<module>:v1:<action>:<short id>`, at most 100 characters, **untrusted input**: parsed with a schema,
  state loaded from the database, and every click authorized again for the member who clicked.
- Errors reach the member as a generic ephemeral message with a reference id. Missing permission or access (50013,
  50001) is explained, not retried.

## Events, jobs and output

- Gateway events and scheduled jobs of a module run only for servers where it is enabled.
- Modules talk through domain events (outbox table) or `bot-domain` services, never by importing each other.
- The client default is `allowedMentions: { parse: [] }`; a mention needs an explicit option and the author's own
  right to use it. Text from members or external sources is escaped.
- Handlers parse and reply; services take plain values and receive an `actor`; only `bot-db` writes SQL.
- Every user-facing string comes from the module's i18n namespace, in both languages.
- Logs carry ids and event types only: no message content, names or interaction tokens.

## Turning a module off

Commands answer with the notice, events and jobs stop, data stays until deleted. "My data" hooks and retention purge
**keep running** for every installed module, enabled or not.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| MD-1 | Pipeline order and any path that reaches a handler without it |
| MD-2 | `custom_id`, modal fields, options and autocomplete as attacker-controlled input |
| MD-3 | Bot output built from member or external text (mentions, links, embeds) |
| MD-4 | A module loaded in a process runs with all that process can reach |

## Test plan (risk paths)

- Each pipeline step refuses and the handler is not called; events and jobs of a disabled module do nothing.
- A tampered or foreign `custom_id` and a click by another member are refused.
- Every boot check fails the boot.
- User text with `@everyone`, role and user mentions notifies nobody.
