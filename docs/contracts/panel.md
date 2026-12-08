# Contract: panel API and session (T-22)

Status: **proposed**, pending threat model (T-23). Risk: High (authentication, sessions, staff powers).
Decisions: OD-23 with D6 (edge access in front of the panel) and D36 (staff two-factor), feature F-121.
OAuth2 facts checked 2026-12-08 (`discord-dev` plugin and Discord's server metadata); Cloudflare Access docs likewise.

`web` serves the single-page app and the API from one origin, with no CORS. It holds no bot token.

## Optional edge access check (Cloudflare Access)

When configured, every request needs a valid `Cf-Access-Jwt-Assertion`: signature against the team's
`/cdn-cgi/access/certs`, `iss` equal to the team domain, `aud` containing this application's tag, `exp` and `nbf`.
Keys are cached and fetched again on an unknown key id (they rotate; the previous one stays valid for a while). Missing
or invalid: 403 before anything else. It is a second gate, never an identity: Discord login still applies.

## Login

1. `GET /auth/login`: create `state` and a PKCE verifier (S256), store them server-side in `oauth_flow` (single use,
   10 minutes), tie them to a short cookie, redirect to Discord with scope **`identify` only**.
2. `GET /auth/callback`: stop on `error`; compare `state` (constant time); require `iss` = `https://discord.com`;
   exchange the code on the server with the verifier and client secret; read the current user (id, name, `mfa_enabled`).
3. Refuse without two-factor when required, or when the mirror shows no server where the user may use the panel. The
   refusal does not say which servers exist.
4. **Discard and revoke the Discord token**: none is stored. Create a new session and redirect to a fixed local path.

The redirect URI comes from configuration, never from request headers, and no `next` parameter takes a URL.

## Session

| Item | Rule |
|---|---|
| Cookie | `__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Lax`, random 256-bit value |
| Storage | only a keyed hash in `panel_session`; no IP address, no tokens |
| Lifetime | 30 minutes idle, 12 hours absolute; new value at each login |
| Authorization | resolved **on every request** from the mirror; nothing about roles is cached in the session |
| End | logout deletes it; losing the panel capability, leaving or being banned makes the next request fail |
| Sensitive writes | need a login younger than 15 minutes |

**CSRF:** every state-changing request needs the session's token in `X-CSRF-Token`, an `Origin` equal to the configured
one and `Content-Type: application/json`. `GET` never changes anything.

**Headers:** `default-src 'self'` policy without inline script (images also from Discord's CDN), `frame-ancestors
'none'`, HSTS, `nosniff`, `Referrer-Policy: no-referrer`, no caching of API responses. Login and API are rate limited.

## API v1

JSON envelope `{ success, data, error: { code, message }, meta }`. Zod schemas in `bot-contracts` are the source of
truth; the OpenAPI 3.1 file is generated from them. Paths below `/api/v1/guilds/{guildId}`:

| Method and path | Capability | Request → `data` |
|---|---|---|
| `GET /api/v1/me` | session | → `{ user: { id, name }, guilds: [{ id, name, capabilities }], csrfToken }` |
| `GET /modules` | `core.panel.access` | → `[{ id, enabled, hasSettings }]` |
| `PUT /modules/{moduleId}` | `core.modules.manage` | `{ enabled }` → the module item |
| `GET`, `PUT /modules/{moduleId}/settings` | the module's | `{ revision, value }` both ways; value follows the module schema |
| `GET /roles` | `core.panel.access` | → `[{ id, name, position, managed }]` |
| `GET /channels` | `core.panel.access` | → `[{ id, name, type, parentId, hidden }]` |
| `GET`, `PUT /permissions` (sensitive) | `core.permissions.manage` | `{ revision, grants: [{ roleId, capability, effect }], commandRules: [{ commandKey, subjectType, subjectId, effect, cooldownSeconds? }] }`; `PUT` replaces, and every added or removed entry is authorized |
| `PUT /locale` | `core.modules.manage` | `{ locale: 'pt-BR' \| 'en' }` → same |
| `GET /audit?cursor&limit` | `core.audit.read` | → `[{ id, at, actor, action, target, outcome, reason }]`, `meta.nextCursor`; limit at most 100; the read is recorded |
| `GET /actions/{id}` | the action's | → `{ id, status, errorCode?, result? }` of [a request](jobs.md) |

`POST /auth/logout` (with CSRF) ends the session. F0 has no route that creates an action.

Errors: 401 no session; 403 `forbidden`, `csrf` or `reauth_required` (send the user to login again); 404 unknown **or
not visible** server or object; 409 `revision` conflict; 422 invalid; 429 rate; 503 stale mirror (writes only).
Messages carry no internal detail. Every id in a path or body is checked to belong to the server in the path. Writes go
through the same services as Discord commands and are audited.

## Sensitive surfaces (T-23)

| Id | Surface |
|---|---|
| PN-1 | OAuth flow: `state`, PKCE, `iss`, redirect, code exchange |
| PN-2 | Session cookie, fixation, expiry, revocation |
| PN-3 | CSRF, origin, cross-site scripting through names and settings text |
| PN-4 | Object-level authorization across servers |
| PN-5 | Edge check bypass by reaching `web` directly |

## Test plan (risk paths)

- Callback rejects wrong, reused or expired `state`, wrong `iss`, wrong verifier and missing two-factor.
- Missing or invalid edge token is refused when the check is on (wrong `aud`, `iss`, expiry, signature).
- Each write refused without CSRF token or with a foreign `Origin`.
- Every route refused for another server and without the capability; end to end login, change and logout.
- A member who loses the role loses access on the next request.
