# Contributing

Thanks for helping. The project is in early development: the workspace builds and tests, and there are no features yet.
Feedback on the docs, the contracts and the feature catalog is very welcome.

## Before you start

- Read [AGENTS.md](AGENTS.md): it holds the rules for humans and agents (git, secrets, data protection, stack,
  dependencies, i18n).
- Search existing issues first. For a larger change, open an issue and agree on the approach before writing code.
- Security problems: do not open an issue, see [SECURITY.md](SECURITY.md).

## How to contribute

1. Fork the repository and create a branch named `type/short-name`, for example `feat/warn-command`.
2. Make a focused change. One topic per pull request.
3. Write commits in [Conventional Commits](https://www.conventionalcommits.org/) format with an optional scope:
   `feat fix docs style refactor perf test build ci chore revert`.
4. Run the checks for what you changed (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`,
   `pnpm i18n:check`) and say which in the pull request.
5. Open a pull request against `main`. Direct pushes to `main` are not accepted.

## Rules that reviewers check

- No secrets, tokens or `.env` files.
- No personal data in logs.
- Every user-facing string exists in both catalogs (pt-BR and en) with the same key.
- Every new dependency is GPL-3.0-compatible, maintained and justified in the pull request.
- Behavior of Discord's API is checked against the official documentation, not memory.

## License of contributions

By submitting a contribution you agree to license it under GPL-3.0, the license of this project. No separate CLA or
sign-off is required.

## Conduct

Be respectful and constructive. Maintainers may close discussions or block people who are not.
