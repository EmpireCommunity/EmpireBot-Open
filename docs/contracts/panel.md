# Contract: panel API and session (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code.
Risk: High (authentication, sessions,
staff powers).
Decisions: OD-23 with D6 (edge access in front of the panel) and D36 (staff two-factor), OD-35, OD-40, feature F-121.
OAuth2 facts checked 2026-12-08 (`discord-dev` plugin and Discord's server metadata); Cloudflare Access docs likewise.

Sections changed for the module system are **proposed** until the maintainers approve them ([README](README.md)).

`web` serves the single-page app and the API from one origin, with no CORS. It holds no bot token.

## First version: the verification page

**Proposed.** Decisions: OD-61 (the panel comes later; the two-factor login stays), OD-35. Until the panel is built,
`web` serves one page: a staff member signs in with Discord, and the page records that their account has two-factor on.
**It opens no session**, shows no server data and changes nothing but `staff_verification`. Of the rest of this file,
only [the edge access check](#optional-edge-access-check-cloudflare-access) and the client address rule under
[Session](#session) apply to it; Login, Session, Mirror freshness and API v1 describe the panel.

Discord facts, checked 2026-12-24 (`discord-dev` plugin and the pages named):

| Fact | Source |
|---|---|
| Scope `identify` returns the user `id` and `mfa_enabled` (whether the account has two-factor on) | [User object](https://docs.discord.com/developers/resources/user#user-object) |
| `state` binds the request to the browser; the response carries `iss` = `https://discord.com` | [State and security](https://docs.discord.com/developers/topics/oauth2#state-and-security), [issuer identification](https://docs.discord.com/developers/topics/oauth2#issuer-identification) |
| A code works once: the OAuth standard, not stated by Discord, so the page does not depend on it | [RFC 6749, 4.1.2](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2) |
| PKCE: only `S256`; a verifier of 43 to 128 characters, sent again at the exchange | [PKCE](https://docs.discord.com/developers/topics/oauth2#authorization-code-grant-pkce) |
| Token and revocation requests are form encoded only; revoking a token ends the whole authorization | [OAuth2](https://docs.discord.com/developers/topics/oauth2#authorization-code-grant) |
| 401, 403 and 429 answers count towards a temporary block of the address, shared with anything else behind it | [Invalid request limit](https://docs.discord.com/developers/topics/rate-limits#invalid-request-limit-aka-cloudflare-bans) |

**What it proves:** that the Discord account that authorized has two-factor on. Discord does not say whether a code was
typed in that browser session, so a browser already signed in to Discord passes without one.

### Routes

All `GET`, below the path of `PUBLIC_URL`. Any other path or method is 404; `HEAD` is not answered, so that nothing but a
real visit consumes a callback. Request bodies are refused and each query value is at most 512 characters. A repeated
query parameter or flow cookie is invalid.

| Route | Does |
|---|---|
| `/` | the page: what it is for, what is stored, a link to sign in. Also `/assets/verify.css`. No script, nothing from other origins |
| `/auth/login` | starts the flow and redirects to Discord |
| `/auth/callback` | the only redirect URI (`PUBLIC_URL` + `/auth/callback`); finishes the flow and renders the result |

### Flow

**Start** (`/auth/login`), with no database write:

1. Build the flow value `v1.<expiry>.<nonce>`: expiry 10 minutes ahead, nonce 32 random bytes.
2. Derive, with HMAC-SHA-256 under the session key, `state` (label `empirebot/verify/state/v1`) and the PKCE
   `code_verifier` (label `empirebot/verify/pkce/v1`) from the flow value, both base64url. The verifier goes only to
   Discord, at the exchange. Nothing else may use these labels, the panel included.
3. Set the flow cookie to the flow value and redirect to `https://discord.com/oauth2/authorize` with
   `response_type=code`, `client_id`, `scope=identify`, `redirect_uri`, `state`, `code_challenge`,
   `code_challenge_method=S256` and `prompt=consent`.

**Callback** (`/auth/callback`), in this order:

1. With `error`: say it was cancelled. Nothing else happens.
2. The flow cookie is present, well formed and not expired, and `state` equals the one derived from it (constant time).
   Then `iss` = `https://discord.com` and `code` is present. **A flow is used once**: its nonce is remembered in memory
   until the flow expires, before the exchange. Otherwise: invalid or expired, **no call to Discord**.
3. Exchange the code at `https://discord.com/api/v10/oauth2/token`: form encoded, client secret by HTTP Basic,
   `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`. The answer must be a `Bearer` token whose
   `scope` holds `identify`.
4. `GET /users/@me` with that token. Only `id` and `mfa_enabled` are read. The body is at most 64 KiB and must hold a
   valid snowflake `id`; `mfa_enabled` is a boolean or absent. Anything else is a Discord failure: nothing is written or
   deleted.
5. `mfa_enabled` not `true` (absent included): **delete** the person's `staff_verification`, whatever their roles or the
   state of the mirror, and stop.
6. [Eligibility](#eligibility). Eligible: record the login in `staff_verification`, dated by the database
   ([lifetimes](#cookie-and-lifetimes)).
7. After a successful exchange, on every path, failures included: revoke the token
   (`/oauth2/token/revoke`, form encoded, same client authentication). No access or refresh token is stored. A failed
   revocation is tried once more, logged, and does not change the answer. Revocation is exempt from the pause after a 429
   ([limits](#limits)), and continues if the browser disconnects or the process is stopping.

   With `DISCORD_REVOKE_TOKENS=false` there is **no call to the revocation endpoint on any path**, a refused exchange
   that still gave a token included. It is for a login application shared with other services, where revoking ends the
   person's authorization in all of them. The token is still only held in memory, never stored or logged, and dropped
   at the end of the sign-in; at Discord it stays valid until it expires.

Calls to Discord go to fixed URLs, follow no redirect and time out after 10 seconds. The exchange is never retried. A
second callback of the same flow, at the same time included, shows "invalid or expired".

### Eligibility

`staff_verification` is written only for a person who **holds** `core.panel.access` or a sensitive capability of an
installed module in at least one server the bot is in. Holding is as in
[changing grants](permissions.md#changing-grants-and-command-rules): the server owner holds every capability; a setup
capability is also held with `Administrator` or `Manage Server`; otherwise a role of the person (`@everyone` included)
is granted it and none is denied it. It is computed from the mirror by one function in `bot-core`, next to `authorize`,
without the two-factor step.

Only a **fresh** server ([freshness](permissions.md#panel-two-factor-and-freshness)) can make someone eligible. When none
does and a server the bot is in is not fresh, the answer is "try later", not a refusal. No answer names a server or
says which one counted. The record gives nothing by itself: the bot still checks roles and capabilities at every action.

### Cookie and lifetimes

| Item | Value |
|---|---|
| Flow cookie | `__Host-empirebot_verify`; `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`, `Max-Age=600` |
| Contents | the flow value only: no verifier, no token, nothing about the person |
| End | deleted by a callback whose `state` matched; a new start replaces it |
| Session | none: no session cookie, no `panel_session`, no `oauth_flow` table |
| `staff_verification` | counts for 30 days ([two-factor](permissions.md#recent-two-factor-verification)); purged after that; removed by a login without two-factor and by "my data" erase |

Stored: the Discord user id and the time, one row per person. Written by `web` only (callback, steps 5 and 6), only for
the id Discord returned in that request, never for an id from the address, a cookie or a form. **The database dates the
record**: the time is `DEFAULT now()`, `web` has `INSERT` on the user id column only and no `UPDATE`, and a renewal is a
`DELETE` and an `INSERT` in one transaction. `bot` reads it and deletes it (erase, purge). No `audit_event`: the record is per person, not per server; the log line below is the trail.

The database role of `web` needs no other write until the panel exists ([runtime](runtime.md#database-roles)).

### What the person sees

Language: the highest-weighted preference of `Accept-Language` decides: one starting with `pt` gives pt-BR, anything
else en. The text lives in the
`panel` namespace of the catalogs. No page shows a name, a server, a role or an internal detail.

| Case | Status | pt-BR | en |
|---|---|---|---|
| The page | 200 | Confirme que sua conta do Discord usa a verificação em duas etapas para liberar os comandos de staff. Guardamos seu ID do Discord e o horário, por até 30 dias. Botão: **Entrar com o Discord** | Confirm that your Discord account uses two-factor authentication to unlock staff commands. We keep your Discord ID and the time, for up to 30 days. Button: **Sign in with Discord** |
| Recorded | 200 | Verificação concluída. Os comandos que suas permissões liberam funcionam por 30 dias. Pode fechar esta página. | Verification complete. The commands your permissions allow work for 30 days. You can close this page. |
| Two-factor off | 403 | Sua conta não tem a verificação em duas etapas ativada. Ative em Configurações de usuário > Minha conta e tente de novo. Qualquer verificação anterior foi removida. | Your account does not have two-factor authentication on. Turn it on in User Settings > My Account and try again. Any earlier verification was removed. |
| Not eligible | 403 | Esta conta não tem permissão de staff que precise desta verificação. Nada foi registrado. Confira se entrou com a conta certa. | This account has no staff permission that needs this verification. Nothing was recorded. Check that you signed in with the right account. |
| Cancelled at Discord | 200 | Você cancelou a autorização. Nada mudou. | You cancelled the authorization. Nothing changed. |
| Invalid or expired (also `invalid_grant`) | 400 | Este pedido expirou ou não é válido. Comece de novo. | This request expired or is not valid. Start again. |
| Discord failed, timed out or limited us | 503 | Não foi possível falar com o Discord agora. Tente de novo em alguns minutos. | We could not reach Discord. Try again in a few minutes. |
| Mirror not fresh | 503 | O bot ainda está sincronizando o servidor. Tente de novo em alguns minutos. | The bot is still syncing the server. Try again in a few minutes. |
| Too many attempts | 429 | Muitas tentativas. Aguarde alguns minutos. | Too many attempts. Wait a few minutes. |
| Anything else (database, client secret refused) | 500 | Algo deu errado. Tente de novo mais tarde. | Something went wrong. Try again later. |

Every result except "Recorded" links back to `/`. The edge access check refuses with a bare 403.

### Headers

Every response: `Content-Security-Policy: default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none';
frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`,
`Cross-Origin-Opener-Policy: same-origin`, and `Strict-Transport-Security: max-age=31536000` when `PUBLIC_URL` is https.
No CORS header.

### Limits

Kept in memory (one instance; a restart forgets them). A client is its [address](#session), IPv6 by /64; at most 10,000
are remembered, the oldest dropped first. IPv4-mapped addresses are converted to IPv4 before limits and proxy matching.
Over a limit: 429 with `Retry-After`.

| Limit | Value |
|---|---|
| `/auth/login` and `/auth/callback` together, per client | 10 in 5 minutes |
| `/` and assets, per client | 60 in 1 minute |
| Code exchanges, counted after step 2 of the callback | 5 in 5 minutes per client, 20 in 5 minutes per IPv6 /48, 300 in 1 minute in total, at most 20 at once |
| After a 429 from Discord | no call to Discord, revocation excepted, until its `Retry-After` has passed; 60 s when that is missing or invalid |
| Connections | headers at most 16 KiB, received within 10 s; a request ends after 60 s; a maximum of open connections |

Behind a proxy that is not listed as trusted, every visitor shares one address and so one limit. A host reachable from the
whole internet should turn the [edge access check](#optional-edge-access-check-cloudflare-access) on: the limits slow an
attack with many addresses, they do not stop it.

### Logs

Event types and opaque ids only: `verify.recorded` and `verify.removed` (user id), `verify.refused` (user id, cause code),
`verify.invalid_flow` (cause code), `verify.discord_error` (step, status), `verify.revoke_failed` (status),
`verify.rate_limited` (a count, at most once a minute), `verify.failed` (step; database errors), `security.access_denied`.
The request log of the framework is off, because it prints the callback address; the reverse proxy should not log query
strings either. Never an address (the request's or the
client's), a code, `state`, verifier, cookie, token or secret.

### Configuration

Read by the config module, with the [rules for configuration](runtime.md#configuration). `web` keys:

| Key | Rule |
|---|---|
| `PUBLIC_URL` | required. `https` origin, optionally with a path prefix, which the proxy keeps; no query, fragment, user or trailing slash. `http` only for `localhost` or `127.0.0.1` with `APP_PROFILE=development` |
| `DISCORD_CLIENT_ID` | required; the id of the login application, not a secret. It may differ from the application of the bot |
| `DISCORD_REVOKE_TOKENS` | `true` (default) or `false`, anything else stops the start; `false` turns off step 7 of the [flow](#flow) |
| `DISCORD_CLIENT_SECRET[_FILE]` | required |
| `SESSION_KEY[_FILE]` | required; derives the flow values. Changing it only ends logins in progress |
| `WEB_HOST`, `WEB_PORT` | listener; `127.0.0.1` and `8080` by default. A container sets `WEB_HOST` |
| `TRUSTED_PROXIES`, `CLIENT_ADDRESS_HEADER` | both or neither: addresses or CIDR ranges, and the one header read from them. With a list in the header, the right-most address that is not a trusted proxy. Missing, repeated or invalid from a trusted proxy: the connection address. A `/0` range is refused |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUDIENCE` | both or neither: turns the edge access check on. Only RS256; keys only from `https://<team domain>/cdn-cgi/access/certs`, 5 s timeout, at most one refetch in 30 s for unknown key ids; no usable key: 403 |

`bot` also reads `PUBLIC_URL`, optional: when set, the `two_factor_required` refusal includes it.

The owner of the Discord application registers the redirect URI, exactly, under OAuth2 → Redirects. `web` speaks plain
HTTP and is published only behind an HTTPS reverse proxy.

### Health

As in [health](runtime.md#health): `web` is healthy with the database reachable and its listener open. Discord is not
part of it, and the health port is not the public one.

### Composition

`createWebApp({ modules, catalogs, config, pool, logger, discord, clock })`: every port is mandatory, with no default.
`modules` gives the sensitive capabilities; `discord` is the three calls above; tests inject a fake one. No environment
variable changes where those calls go.

### Test plan of the page

- Start to record, end to end with a real database and a fake Discord; the token is revoked and appears nowhere.
- No call to Discord without the cookie, with another flow's or an altered `state`, an expired or altered flow value,
  a wrong or missing `iss`, or no `code`; `invalid_grant` shows invalid or expired.
- `mfa_enabled` false or absent removes the record and writes none, also for a stale mirror and a person with no role.
- Eligibility: owner, grant, deny over grant, `Manage Server`, no role, a member who left, a server left, stale mirror.
- Token revoked on refusal and on a database failure.
- With revocation off: no revocation call when recorded, refused or refused at the exchange.
- Edge check, forged forwarded address, each limit at its boundary (clock injected), headers on errors too.
- `web`, on a real PostgreSQL, is refused writes on grants, command rules, settings, modules, the revision and the audit log,
  the reads it does not use, and setting the time of a record; a renewal works, and a failed one keeps the old record.
- One flow used twice, or by two callbacks at once: one exchange. One flow's code in another flow, a repeated parameter or
  cookie: refused.
- Junk codes from one client, or from many /64s of one /48, stop at their caps while another client still completes.
- Malformed, oversized or redirecting answers of Discord, and timeouts: no write and no delete. The token is revoked after a
  disconnect, during a 429 pause and after a database failure.

## Optional edge access check (Cloudflare Access)

When configured, every request needs a valid `Cf-Access-Jwt-Assertion`: signature against the team's
`/cdn-cgi/access/certs`, `iss` equal to the team domain, `aud` containing this application's tag, `exp` and `nbf`.
Keys are cached and fetched again on an unknown key id (they rotate; the previous one stays valid for a while). They are
also fetched again once they are 10 minutes old: while the team's address does not answer then, every request gets 403
(the check fails closed). Missing or invalid: 403 before anything else. It is a second gate, never an identity: Discord login still applies.

## Login

1. `GET /auth/login`: start a flow built as in [Flow](#flow), with labels and a cookie name of its own; it stores nothing
   on the server: the **flow cookie** holds the flow value, and `state` and the PKCE verifier (S256) are derived from it.
   Redirect to Discord with scope **`identify` only**.
2. `GET /auth/callback`: stop on `error`; require the flow cookie, not expired, and compare `state` with the one derived
   from it (constant time); require `iss` = `https://discord.com`; use the flow once, its nonce remembered in the
   memory of the one `web` instance until it expires (a second instance would need a shared store); exchange the code on the server with the verifier and client secret; read the current user (id,
   name, `mfa_enabled`); delete the flow cookie.
3. Without `mfa_enabled`, delete any `staff_verification` of this user, whatever happens next.
4. The mirror must be fresh (503 otherwise). Refuse without two-factor when required, or when the mirror shows no server
   where the user holds `core.panel.access` or a sensitive capability. The refusal does not say which servers exist.
5. With `mfa_enabled`, record `staff_verification`
   ([permissions.md](permissions.md#recent-two-factor-verification)).
6. **Discard and revoke the Discord token** (on refusals too): none is stored. A user with `core.panel.access` somewhere
   gets a new session and a redirect to a fixed local path; a user with only sensitive capabilities gets a page saying
   the verification was recorded, and **no session**.

The redirect URI comes from configuration, never from request headers, and no `next` parameter takes a URL.

| Flow cookie | Value |
|---|---|
| Name | `__Host-` prefix, different from the session cookie |
| Attributes | `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain` |
| Contents | the flow value only |
| Lifetime | 10 minutes, checked by the server too; deleted by a callback whose `state` matched |

**Limits on starting a login** (it needs no session): a limit per client address ([limits](#limits)); over it, 429.
A start stores nothing, so there are no pending flows to cap or purge.

## Session

| Item | Rule |
|---|---|
| Cookie | `__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, random 256-bit value |
| Storage | only a keyed hash in `panel_session`; no IP address, no tokens |
| Lifetime | 30 minutes idle, 12 hours absolute; new value at each login |
| Authorization | resolved **on every request** from the mirror; nothing about roles is cached in the session |
| End | logout deletes it; losing the panel capability, leaving or being banned makes the next request fail |
| Sensitive writes | need a login younger than 15 minutes |

**CSRF:** every state-changing request needs the session's token in `X-CSRF-Token`, an `Origin` equal to the configured
one and `Content-Type: application/json`. `GET` never changes anything.

**Headers:** `default-src 'self'` policy without inline script (images also from Discord's CDN), `frame-ancestors
'none'`, HSTS, `nosniff`, `Referrer-Policy: no-referrer`, no caching of API responses. Login and API are rate limited.

**Client address:** used only in memory for the limits. It is the address of the connection. A forwarded-address header
is read **only** when the connection comes from a proxy listed in the host configuration, and only the header configured
for that proxy; otherwise the header is ignored.

## Mirror freshness

Authorization comes from the mirror, so an old mirror limits reading too. `guild_sync` keeps when the server was last
fresh ([permissions.md](permissions.md#panel-two-factor-and-freshness)).

| Request | The server must have been fresh within |
|---|---|
| Every write, the login callback, and every response with data about people (`/audit`, `/actions/{id}`, member records) | 60 s |
| Other reads (`/me`, `/modules`, settings, `/roles`, `/channels`, `/permissions`) | 10 minutes |
| `POST /auth/logout` | no requirement |

Older: 503. Each route declares whether its response holds data about people; a route that does not declare it is
treated as if it did.

## API v1

JSON envelope `{ success, data, error: { code, message }, meta }`. Zod schemas in `bot-contracts` are the source of
truth; the OpenAPI 3.1 file is generated from them. Paths below `/api/v1/guilds/{guildId}`:

| Method and path | Capability | Request → `data` |
|---|---|---|
| `GET /api/v1/me` | session | → `{ user: { id, name }, guilds: [{ id, name, capabilities }], csrfToken }` |
| `GET /modules` | `core.panel.access` | → `[{ id, enabled, hasSettings }]` |
| `PUT /modules/{moduleId}` | `core.modules.manage` | `{ enabled }` → the module item |
| `GET`, `PUT /modules/{moduleId}/settings` | the module's `settings.capability` | `{ revision, value }` both ways; value follows the module schema |
| `GET /roles` | `core.panel.access` | → `[{ id, name, position, managed }]` |
| `GET /channels` | `core.panel.access` | → `[{ id, name, type, parentId, hidden }]` |
| `GET`, `PUT /permissions` (sensitive) | `core.permissions.manage` | `{ revision, grants: [{ roleId, capability, effect }], commandRules: [{ commandKey, subjectType, subjectId, effect?, cooldownSeconds? }] }` (at least one of the last two); `revision` is the server's [permission revision](permissions.md#changing-grants-and-command-rules); `PUT` replaces, and every added or removed entry is authorized |
| `PUT /locale` | `core.modules.manage` | `{ locale: 'pt-BR' \| 'en' }` → same |
| `GET /audit?cursor&limit` | `core.audit.read` | → `[{ id, at, producer, actor, action, target, outcome, reason }]`, `meta.nextCursor`; limit at most 100; the read is recorded |
| `GET /actions/{id}` | the action's | → `{ id, status, errorCode?, result? }` of [a request](jobs.md) |

`POST /auth/logout` (with CSRF) ends the session. F0 has no route that creates an action, and `GET /actions/{id}`
arrives with the first action type ([jobs.md](jobs.md#action_request)). The panel's session tables add their data
declarations to the core ([data.md](data.md#data-hooks)).

Errors: 401 no session; 403 `forbidden`, `csrf`, `reauth_required` (send the user to login again) or
`two_factor_required`; 404 unknown **or not visible** server or object; 409 `revision` conflict; 422 invalid; 429 rate;
503 mirror too old. Messages carry no internal detail. Every id in a path or body is checked to belong to the server in
the path; the one exception is a [stored command rule](permissions.md#command-rules) whose role or channel no longer
exists, which `PUT /permissions` may send back unchanged. Writes go through the same services as Discord commands and are
audited.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| PN-1 | OAuth flow: `state`, PKCE, `iss`, redirect, code exchange, flow cookie |
| PN-2 | Session cookie, fixation, expiry, revocation, mirror freshness |
| PN-3 | CSRF, origin, cross-site scripting through names and settings text |
| PN-4 | Object-level authorization across servers |
| PN-5 | Edge check bypass by reaching `web` directly; forged client address |

## Test plan (risk paths)

- Callback rejects wrong, reused or expired `state`, wrong `iss`, wrong verifier and missing two-factor.
- Missing or invalid edge token is refused when the check is on (wrong `aud`, `iss`, expiry, signature).
- Each write refused without CSRF token or with a foreign `Origin`.
- Every route refused for another server and without the capability; end to end login, change and logout.
- A member who loses the role loses access on the next request.
- With the bot stopped (injected clock): writes and personal-data reads answer 503 after 60 s, other reads after 10 min.
- Login without panel access records the verification and creates no session; a login without two-factor removes it.
- A forwarded-address header from an unlisted peer is ignored; over the limits no flow is started.
