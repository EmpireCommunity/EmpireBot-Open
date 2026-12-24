# @empirecommunity/bot-contracts

Schemas and types shared by the EmpireBot packages.

The schema of the module manifest (queues, intents, capabilities, commands and components), the `custom_id` format,
the types of the handlers of a module (message events included) and of `authorize`, the data hooks every module declares (`ModuleData`), and the
supported languages. `zod` is a peer dependency: the
consumer declares it, at one exact version.

Part of [EmpireBot-Open](https://github.com/EmpireCommunity/EmpireBot-Open), licensed GPL-3.0-only. What this package may
depend on is set in the
[packages contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/packages.md).
