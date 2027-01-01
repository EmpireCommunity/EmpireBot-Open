# EmpireBot-Open

A generic, self-hosted Discord bot for moderation, automod and community features. Run it on your own server, turn on
only the modules you want, and keep your community's data in your own database.

Maintained by [EmpireCommunity](https://empirecommunity.org) ([Discord](https://empirecommunity.org/discord)).
Licensed under GPL-3.0.

## Status

**Early development: there are few features yet.** `migrate` prepares the database, and `bot` and `web` start, connect to
it and answer a health check. `bot` connects to Discord and has `/bot` (the member's preferences and the server's
modules, language, permissions, alerts and blocks) and a first moderation module (ban, permanent or temporary, kick, mute,
warn, their undo and a member's history), which is off in a server until staff switch it on with `/bot modules` and grant its capabilities
with `/bot permissions`. Its commands need the bot to have Ban Members, Kick Members and Moderate Members, and a role
above the members it acts on. Members export and delete their own data with `/bot data`. The commands that change permissions or block members ask for a recent two-factor confirmation, which
`web` records: staff sign in with Discord on [its one page](#two-factor-verification-page). A second module gives
[join roles and a verification button](#join-roles-and-verification), off until switched on too. A third posts
[welcome and farewell messages](#welcome-and-farewell). It needs the Server Members Intent turned on, and its commands are registered by a
separate step ([gateway](packages/gateway/README.md)). The web process serves no panel yet. The phase 0 contracts were
approved by the maintainers on 2026-12-08. The development plan and roadmap are in [docs/plan.md](docs/plan.md).

## Quick start (development)

You need Node.js 24 LTS and [pnpm](https://pnpm.io/installation); pnpm switches to the version pinned in
`package.json`. Building and the unit tests need nothing else.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm migrate        # then: pnpm start:bot, pnpm start:web
```

The three processes need PostgreSQL 18 with the roles created from `docker/postgres/`, and the variables listed in
`.env.example`. The header of `compose.yaml` shows how to run everything with Docker, and how to create the roles on a
volume that is older than those files.

Checks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm i18n:check` and, with a throwaway database,
`pnpm test:integration`.

## What it will do

About 80 features, grouped as modules that each server enables or disables. Full list with ids:
[docs/features.md](docs/features.md).

| Group | Examples |
|---|---|
| Moderation | ban, kick, mute, warnings with automatic punishment, member file, votekick, ban appeals |
| Automod | anti-spam, anti-raid, content filter, honeypot channel |
| Logs and audit | numbered cases, message, member, voice and server logs |
| Joining and roles | button verification, welcome, auto role, applications, self-assignable and temporary roles, Linked Roles |
| Levels and profile | XP by message and voice, rank, level roles, reputation, achievements, profile |
| Economy | virtual coin, wallet, shop, raffles, auctions, gambling games (virtual coin only) |
| Events | giveaways, polls, suggestions, starboard, event queue, seasonal events |
| Messages | embed builder, custom commands, automatic replies, scheduled messages, reminders, birthdays |
| Social networks | live and video alerts (Twitch, YouTube and others), invite tracking |
| Fun | minigames, trivia, chat games, creature game, memes |
| Voice | temporary voice rooms |
| AI | optional AI chat (you supply the API key) |
| Setup and privacy | per-command permissions, setup assistant, Discord-side config, staff web panel, "my data" export and delete |

Out of scope: music, real money, NSFW and a few other things, listed at the end of the feature catalog.

## Self-hosting

The intent is that anyone can host it:

- Node.js 24 LTS and TypeScript, discord.js 14
- PostgreSQL
- Docker Compose as the proposed way to run it (see [ADR-0001](docs/adr/0001-architecture-and-stack.md))
- Two processes: the Discord bot and the staff web panel
- The shared code is also published as packages, for projects that build their own modules on it

You will create your own Discord application and bot token. Setup instructions arrive with the first release.

### Two-factor verification page

Staff confirm that their Discord account has two-factor authentication on by signing in on the page `web` serves. The
confirmation counts for 30 days. It needs an https address of your own.

1. In the Discord Developer Portal, under OAuth2, add the redirect `<your address>/auth/callback`, exactly, for
   example `https://staff.example.com/auth/callback`. Save the client secret in `secrets/discord_client_secret`, as
   the header of `compose.yaml` says for every secret, `chmod 444` included.
2. In a `.env` file beside `compose.yaml`, set `PUBLIC_URL` to the address, without a trailing slash, and
   `DISCORD_CLIENT_ID` to the id of the login application, the one of step 1. It may differ from the application of the
   bot. `bot` reads `PUBLIC_URL` too, to say the address to whoever has to verify. After each sign-in the page revokes
   the token. If the login application is shared with other services, set `DISCORD_REVOKE_TOKENS` to `false`: revoking
   there ends the person's authorization in all of them.
3. Put an HTTPS reverse proxy on the same machine in front of `127.0.0.1:8080`, then `docker compose up -d`. If your
   address has a path, the proxy keeps it. Leave query strings out of the proxy's access log: the callback address
   carries the sign-in code. `WEB_PUBLISH` changes the published address and port. A proxy in a container cannot reach
   `127.0.0.1` of the host: publish on an address it can reach, never one open to the internet.
4. So that the limits count each visitor rather than the proxy, set `TRUSTED_PROXIES` to the address `web` sees the
   proxy connect from (with a proxy on the host, the gateway that `docker network inspect empirebot_outbound` shows)
   and `CLIENT_ADDRESS_HEADER` to the header your proxy sets, for example `X-Forwarded-For`. Without this, all visitors
   share one limit and one of them can lock everybody out.

With Cloudflare Access in front, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUDIENCE` make `web` refuse every request without a
valid Access token. An address reachable from the whole internet should turn this check on: the limits slow an attack
from many addresses, they do not stop it.

### Join roles and verification

Turn the `roles` module on with `/bot modules`, grant `roles.configure` with `/bot permissions`, and set it up with
`/roles settings`: up to three join roles, a verification role with the channel for its button, a minimum account age
and a raid pause. Members verify with that button or with `/roles verify`.

The bot needs Manage Roles, and View Channel and Send Messages where the button goes. **Manage Roles is the most powerful
permission the bot asks**: with it, whoever has the bot's token can give any role below the bot's highest one and edit
channel permissions. Put the bot's role just above the roles it gives and below every staff role; the settings screen
warns when it is not. Keep the token secret, and if it leaks, reset it in the Developer Portal at once, then check the
audit log and the roles of the server. A verification button keeps out careless automated accounts, not a script
written to press it: rules screening and the server's verification level are the stronger gates.

**Role panels** are messages where members choose roles: `/roles settings`, then Panels. A panel has a channel you can
write in, up to 25 roles (buttons up to 5, otherwise a menu) and can allow one role at a time; post it, and post again
after a change, since members are offered what was posted. A panel role may carry only the permissions `@everyone` has.
Choosing a role one has takes it off, and `/roles pick` offers the same without the message. A member can press a button
or menu every 2 seconds and change at most 10 roles in 5 minutes. At most 10 panels per server. Deleting a panel stops
its message from answering; delete the message in Discord yourself.

### Welcome and farewell

Turn the `welcome` module on with `/bot modules`, grant `welcome.configure` with `/bot permissions`, and set it up with
`/welcome settings`: a channel and a text for the welcome, and a channel and a text for the farewell. You must be able to
view and write in a channel to choose it. The welcome may use `{member}`, `{server}` and `{count}`; the farewell
`{username}`, `{server}` and `{count}`. The bot needs View Channel and Send Messages in those channels.

Choose the channel before writing its text. Only the members being welcomed can be pinged, whatever the text says;
display names and nicknames are never posted, and bots are neither welcomed nor named. The farewell also names who was
kicked or banned. Joins close together share one message, at most one per channel every 10 seconds, and nobody is
greeted twice within 10 minutes.
What is waiting to be posted is lost on a restart, and a member who leaves while the bot is offline gets no farewell.

### Deleted data and backups

A backup older than a deletion brings the data back. The bot remembers each deletion a member asked for (a tombstone:
server id, member id and time) for `TOMBSTONE_RETENTION_DAYS`, which must be longer than the oldest backup you can
restore. Export the tombstones regularly and keep the file apart from the backups. It holds ids of people: protect it
like a backup, and keep it outside the clone, so that it never enters an image. An export adds to the file it finds,
drops the entries past `TOMBSTONE_RETENTION_DAYS` and never writes over one it cannot read.

Leave the text of messages out of your dumps: the message log keeps it for days, not for as long as a backup lives. A
copy of the whole server or of the database volume holds it, so count how long you keep those in what your privacy
policy states.

```sh
# Outside the clone, readable by you alone: it holds data of people.
(umask 077; docker compose exec -T postgres pg_dump --username=postgres --dbname=empirebot --format=custom \
  --exclude-table-data=empirebot.message_log_message \
  --exclude-table-data=empirebot.message_log_version >~/empirebot.dump)
```

```sh
# A folder the container user (uid 1000) can write to.
sudo install -d -o 1000 -m 700 /var/lib/empirebot-tombstones
tombstones() {
  docker compose run --rm --no-deps -v /var/lib/empirebot-tombstones:/tombstones bot \
    node apps/bot/dist/tombstones.js "$1" /tombstones/tombstones.json
}

tombstones export    # regularly, for example after each backup

# Restoring an older backup: pause the scheduled export until the last command below. Before the bot starts:
docker compose up migrate    # starts postgres too
tombstones apply             # erases what was deleted since, then removes what is past its age
docker compose up -d
```

### Automod

A bait channel, floods and repeated messages, off until a server turns the module on and chooses the rules in
`/automod settings`. The bot's role needs View Channel, Send Messages, Manage Messages, Moderate Members and Ban
Members. Muting and banning also need the `moderation` module on. Repeated messages are detected only with the
privileged Message Content Intent (`MESSAGE_CONTENT_INTENT=true`, turned on in the Developer Portal first). See the
[contract](docs/contracts/messages.md).

## Languages

Brazilian Portuguese (pt-BR) and English, chosen per server and per member.

## Documentation

- [Plan and roadmap](docs/plan.md)
- [Features](docs/features.md)
- [Business rules](docs/business-rules.md)
- [Architecture decision and stack](docs/adr/0001-architecture-and-stack.md)
- [Project structure](docs/project-structure.md)
- [Contracts](docs/contracts/README.md)
- [Rules for humans and agents](AGENTS.md)

## Contributing and security

- Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
- Found a vulnerability? Do not open a public issue: see [SECURITY.md](SECURITY.md).

## License

[GPL-3.0](LICENSE). Any dependency added to this project must be compatible with it.
