import { Secret } from '@empirecommunity/bot-core';

/**
 * The three calls a sign-in makes to Discord (docs/contracts/panel.md, "Flow"): fixed addresses, no redirect followed,
 * 10 seconds each, never retried here. Nothing of an answer is logged or thrown.
 */

export const DISCORD_ISSUER = 'https://discord.com';
export const AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const API = 'https://discord.com/api/v10';
const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;
const USER_AGENT = 'DiscordBot (https://github.com/EmpireCommunity/EmpireBot-Open, 0.0.0)';

/** `invalid_grant`: the code is spent, expired or not ours. `client_refused`: our own id or secret is wrong. */
export interface DiscordFailure {
  readonly ok: false;
  readonly failure: 'invalid_grant' | 'client_refused' | 'unavailable';
  /** Absent when there was no answer. */
  readonly status?: number;
  /** Of a 429 that says it. */
  readonly retryAfterSeconds?: number;
}

/** A failed exchange that still gave a token carries it, to be revoked. */
export type Exchange =
  { readonly ok: true; readonly token: Secret } | (DiscordFailure & { readonly token?: Secret });
export type CurrentUser = { readonly ok: true; readonly id: string; readonly mfaEnabled: boolean } | DiscordFailure;
export type Revocation = { readonly ok: true } | DiscordFailure;

export interface DiscordLogin {
  exchangeCode(code: string, verifier: string): Promise<Exchange>;
  currentUser(token: Secret): Promise<CurrentUser>;
  revokeToken(token: Secret): Promise<Revocation>;
}

export interface DiscordLoginOptions {
  readonly clientId: string;
  readonly clientSecret: Secret;
  /** The same as was sent to Discord at the start. */
  readonly redirectUri: string;
  /** The platform's unless a test gives one. */
  readonly fetch?: typeof fetch;
}

interface Answer {
  readonly status: number;
  readonly retryAfterSeconds?: number;
  /** Undefined when the body is too large or is not a JSON object. */
  readonly body: Readonly<Record<string, unknown>> | undefined;
}

async function readLimited(response: Response): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function objectOf(text: string | undefined): Answer['body'] {
  try {
    const value: unknown = JSON.parse(text ?? '');
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function retryAfterOf(response: Response): number | undefined {
  const value = response.headers.get('retry-after') ?? '';
  return /^[0-9]{1,5}(\.[0-9]+)?$/.test(value) ? Math.ceil(Number(value)) : undefined;
}

function failureOf({ status, body, retryAfterSeconds }: Answer): DiscordFailure {
  const error = body?.['error'];
  const failure =
    error === 'invalid_grant' && status === 400
      ? 'invalid_grant'
      : status === 401 || error === 'invalid_client'
        ? 'client_refused'
        : 'unavailable';
  return { ok: false, failure, status, ...(retryAfterSeconds !== undefined && { retryAfterSeconds }) };
}

const NO_ANSWER: DiscordFailure = { ok: false, failure: 'unavailable' };
const SNOWFLAKE = /^[0-9]{17,20}$/;

export function createDiscordLogin(options: DiscordLoginOptions): DiscordLogin {
  const { clientId, clientSecret, redirectUri, fetch: send = fetch } = options;
  const client = () => `Basic ${Buffer.from(`${clientId}:${clientSecret.reveal()}`).toString('base64')}`;

  // Null for no answer: refused, redirected, cut or too slow.
  const call = async (path: string, init: RequestInit): Promise<Answer | null> => {
    try {
      const response = await send(`${API}${path}`, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const retryAfterSeconds = retryAfterOf(response);
      const body = objectOf(await readLimited(response));
      return { status: response.status, body, ...(retryAfterSeconds !== undefined && { retryAfterSeconds }) };
    } catch {
      return null;
    }
  };
  // Form encoded only: Discord takes nothing else here.
  const post = (path: string, form: Record<string, string>) =>
    call(path, {
      method: 'POST',
      headers: {
        authorization: client(),
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
      },
      body: new URLSearchParams(form).toString(),
    });

  return {
    async exchangeCode(code, verifier) {
      const answer = await post('/oauth2/token', {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      });
      if (!answer) return NO_ANSWER;
      if (answer.status !== 200) return failureOf(answer);
      const { access_token: access, token_type: type, scope } = answer.body ?? {};
      if (typeof access !== 'string' || access === '') return failureOf(answer);
      const token = new Secret(access);
      const usable = type === 'Bearer' && typeof scope === 'string' && scope.split(' ').includes('identify');
      return usable ? { ok: true, token } : { ...failureOf(answer), token };
    },
    async currentUser(token) {
      const answer = await call('/users/@me', {
        headers: { authorization: `Bearer ${token.reveal()}`, 'user-agent': USER_AGENT },
      });
      if (!answer) return NO_ANSWER;
      const { id, mfa_enabled: mfa } = answer.body ?? {};
      const known = typeof id === 'string' && SNOWFLAKE.test(id) && (mfa === undefined || typeof mfa === 'boolean');
      if (answer.status !== 200 || !known) return { ...failureOf(answer), failure: 'unavailable' };
      return { ok: true, id, mfaEnabled: mfa === true };
    },
    async revokeToken(token) {
      const answer = await post('/oauth2/token/revoke', { token: token.reveal(), token_type_hint: 'access_token' });
      if (!answer) return NO_ANSWER;
      return answer.status === 200 ? { ok: true } : failureOf(answer);
    },
  };
}
