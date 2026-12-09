# @empirecommunity/bot-i18n

pt-BR and en message catalogs.

`locales/<language>/<namespace>.json`, one namespace per module plus `errors` for the interaction router. `readCatalogs`
merges several trees (a namespace in two of them stops the start), `createTranslator` fills `{{placeholders}}` and falls
back to English, and `check-parity` compares the keys of the languages.

A key may have variants, as suffixes in this order: `<key>[_female|_male][_<plural category>]`; these suffixes are
reserved. The numeric parameter `count` picks the plural form. `check-parity` compares keys without their suffixes,
asks each plural key for the categories of its language (`pt-BR`: `one`, `many`, `other`; `en`: `one`, `other`) and
asks every key for the neutral form, the one without a gender.

Part of [EmpireBot-Open](https://github.com/EmpireCommunity/EmpireBot-Open), licensed GPL-3.0-only. What this package may depend on is set in the
[packages contract](https://github.com/EmpireCommunity/EmpireBot-Open/blob/main/docs/contracts/packages.md).
