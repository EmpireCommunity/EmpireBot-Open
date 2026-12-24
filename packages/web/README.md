# @empirecommunity/bot-web

Staff panel server. So far it serves one page, where staff sign in with Discord to record that their account has
two-factor authentication on ([contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/panel.md)).
The panel itself, with sessions and an API, is not built.

`createWebApp` returns a Fastify app. Every port is injected, the calls to Discord included
(`createDiscordLogin` gives the real ones).

Part of [EmpireBot-Open](https://github.com/EmpireCommunity/EmpireBot-Open), licensed GPL-3.0-only. What this package
may depend on is set in the
[packages contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/packages.md).
