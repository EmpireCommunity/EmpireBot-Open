# Contract: panel API and session (T-22)

Status: **approved** by the maintainers on 2026-12-08; reviewed for security before code.
Risk: High (authentication, sessions,
staff powers).
Decisions: OD-23 with D6 (edge access in front of the panel) and D36 (staff two-factor), OD-35, OD-40, feature F-121.
OAuth2 facts checked 2026-12-08 (`discord-dev` plugin and Discord's server metadata); Cloudflare Access docs likewise.

Sections changed for the module system are **proposed** until the maintainers approve them ([README](README.md)).

`web` serves the single-page app and the API from one origin, with no CORS. It holds no bot token.

## Optional edge access check (Cloudflare Access)

When configured, every request needs a valid `Cf-Access-Jwt-Assertion`: signature against the team's
`/cdn-cgi/access/certs`, `iss` equal to the team domain, `aud` containing this application's tag, `exp` and `nbf`.
Keys are cached and fetched again on an unknown key id (they rotate; the previous one stays valid for a while). Missing
or invalid: 403 before anything else. It is a second gate, never an identity: Discord login still applies.

## Login

1. `GET /auth/login`: create `state` and a PKCE verifier (S256), store them server-side in `oauth_flow` (single use,
   10 minutes), tie them to the **flow cookie**, redirect to Discord with scope **`identify` only**.
2. `GET /auth/callback`: stop on `error`; compare `state` (constant time); require `iss` = `https://discord.com`;
   exchange the code on the server with the verifier and client secret; read the current user (id, name, `mfa_enabled`);
   delete the flow and the flow cookie.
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
| Lifetime | 10 minutes, deleted at the callback |

**Limits on starting a login** (it needs no session): a limit per client address and a cap on pending flows; over either,
429 and no row. Expired flows are purged.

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
- A forwarded-address header from an unlisted peer is ignored; over the limits no flow row is created.
