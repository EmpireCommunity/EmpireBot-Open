# @empirecommunity/bot-gateway

Discord gateway, interaction router and command deploy.

- `createBotApp`: the gateway connection with only the intents the installed manifests declare, the allow list of
  servers, health, and the conditions that end the process.
- The interaction router: one pipeline for commands, context menus, components, modals and autocomplete. The host gives
  every check as a **port** (`GatewayPorts`); none has a default.
- The handlers of `/bot`, the core's command (data, preferences, modules, language, permissions, alerts, block and
  unblock),
  which hold no rule and no SQL: they call the `services` given to `createBotApp`.
- Change alerts: the host's `alerts` service is asked to deliver while connected and told what a removal left without an
  allowed role or channel; `sendAlert` posts one message that mentions nobody.
- `BotApp.postMessage`: posts one message of a module in the server's language, mentioning nobody, and answers its id.
- `BotApp.roles` (`RolePort`): the channels the bot can view with their overwrites, the end of a member's timeout, and
  adding and removing one role.
- A blocked member gets no reply and a module that is off refuses; only the core's member data commands
  pass both. A module is off in a server until staff switch it on.
- `BotApp.moderation`: what the moderation service asks of Discord (ban, kick, timeout, their reads and the direct
  message), with a signal that stops a call that was not sent yet.
- Message events, for the bot part that declares a `messages` handler: what nobody may read is dropped at intake, then
  `guard`, `record` and `consume` run, each given only the fields of its stage, through bounded queues with a share per
  server. The library keeps no message cache. `messageContent` adds the privileged Message Content Intent when an
  installed module needs it ([message contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/messages.md)).
- `deployCommands`: registers the commands of the installed modules. A dry run unless told to apply, and never run by
  the bot itself.

```sh
# From the Compose installation. The first form only shows the difference.
docker compose run --rm --no-deps bot node apps/bot/dist/deploy.js --guild <server id>
docker compose run --rm --no-deps bot node apps/bot/dist/deploy.js --guild <server id> --apply
```

`--global` registers for every server instead. The overwrite removes whatever is not in the list, so read the dry run.
The `bot` app refuses `--global` while the command of the sample module is installed, which the shipped one does not do.
Do not register the sample module globally from a host of your own either: it is for development.

A host of `createBotApp` ends its process when `fatal` rejects, and runs under a supervisor that waits longer after each
failure: the library may go on trying a failed first connection until the process ends.

Turn on the **Server Members Intent** in the Developer Portal before starting the bot: without it Discord closes the
connection and the process ends with exit 78.

The rules are in the [module contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/module.md).

Part of [EmpireBot-Open](https://github.com/EmpireCommunity/EmpireBot-Open), licensed GPL-3.0-only. What this package
may depend on is set in the
[packages contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/packages.md).
