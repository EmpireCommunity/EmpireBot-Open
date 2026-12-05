# Security policy

EmpireBot-Open will handle Discord server data and member personal data. Treat every report as sensitive.

## Reporting a vulnerability

Report privately, by either route:

- GitHub private vulnerability reporting: the **Security** tab of this repository, then "Report a vulnerability".
- E-mail: **legal@empirecommunity.org**.

Do not open a public issue or pull request, and do not post details in chat or any public channel.

Include what you found, how to reproduce it and the impact. Never include real member data or live credentials; describe
where they are instead. You will receive an acknowledgement; the maintainers decide on the fix and the disclosure.

## Supported versions

There is no released version yet. Once releases exist, the latest release is supported.

## Ground rules for everyone

- No real token, key or `.env` file is ever committed. Use `.env.example` with placeholders.
- If a secret is exposed, rotate it first, then clean up.
- Project rules: [AGENTS.md](AGENTS.md).
