import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { coreManifest, errorSummary, type Logger, type WebConfig } from '@empirecommunity/bot-core';
import type { Pool } from '@empirecommunity/bot-db';
import { type Catalogs, createTranslator } from '@empirecommunity/bot-i18n';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

import { AUTHORIZE_URL, type DiscordLogin } from './discord.js';
import { FLOW_LIFETIME_SECONDS, startFlow } from './flow.js';
import { pageLocale } from './language.js';
import { renderPage, type Result, RESULTS, STYLE } from './pages.js';
import { createVerification } from './verification.js';

/**
 * What web serves until the panel is built: the two-factor verification page (docs/contracts/panel.md, "First version:
 * the verification page"). No session, no script, nothing about a server, and no write but the record of a sign-in.
 */

export interface WebAppOptions {
  /** The installed modules; the core's manifest is added here. */
  readonly modules: readonly { readonly manifest: ModuleManifest }[];
  readonly catalogs: Catalogs;
  readonly config: Pick<WebConfig, 'publicUrl' | 'discordClientId' | 'sessionKey'>;
  readonly pool: Pool;
  readonly logger: Logger;
  readonly discord: DiscordLogin;
  readonly clock: () => number;
}

export const redirectUriOf = (publicUrl: string): string => `${publicUrl}/auth/callback`;

const FLOW_COOKIE = '__Host-empirebot_verify';
const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const MAX_VALUE_LENGTH = 512;

/** The query as sent, or null when a parameter is repeated or too long. */
function queryOf(request: FastifyRequest): URLSearchParams | null {
  const at = request.url.indexOf('?');
  const query = new URLSearchParams(at === -1 ? '' : request.url.slice(at + 1));
  const names = [...query.keys()];
  const long = [...query.values()].some((value) => value.length > MAX_VALUE_LENGTH);
  return new Set(names).size === names.length && !long ? query : null;
}

/** The flow cookie, only when there is exactly one. */
function flowCookieOf(request: FastifyRequest): string | undefined {
  const values = (request.headers.cookie ?? '')
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${FLOW_COOKIE}=`))
    .map((pair) => pair.slice(FLOW_COOKIE.length + 1));
  return values.length === 1 ? values[0] : undefined;
}

const hasBody = ({ headers }: FastifyRequest) =>
  headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) !== 0;

export function createWebApp(options: WebAppOptions): FastifyInstance {
  const { config, logger, clock } = options;
  const { publicUrl, sessionKey, discordClientId } = config;
  const path = new URL(publicUrl).pathname;
  const prefix = path === '/' ? '' : path;
  const translator = createTranslator(options.catalogs, (key) => logger.warn('i18n.missing', { key }));
  const manifests = [coreManifest, ...options.modules.map(({ manifest }) => manifest)];
  const verification = createVerification({ ...options, manifests, sessionKey });
  // Callbacks still running: a sign-in ends, its token revoked, even when the browser left or the process stops.
  const running = new Set<Promise<unknown>>();

  // No logger of the framework: its request log would print the callback address. HEAD consumes nothing.
  const app = Fastify({ logger: false, exposeHeadRoutes: false });

  const page = (request: FastifyRequest, reply: FastifyReply, result: Result) =>
    reply
      .code(RESULTS[result])
      .type('text/html; charset=utf-8')
      .send(renderPage(translator, pageLocale(request.headers['accept-language']), result, prefix));

  app.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'GET') return reply.code(404).send();
    if (hasBody(request) || !queryOf(request)) return page(request, reply, 'invalid');
    return undefined;
  });
  app.addHook('onClose', async () => {
    await Promise.allSettled(running);
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send());
  app.setErrorHandler((error, request, reply) => {
    logger.error('verify.failed', { step: 'request', ...errorSummary(error) });
    return page(request, reply, 'failed');
  });

  for (const route of prefix === '' ? ['/'] : [prefix, `${prefix}/`]) {
    app.get(route, (request, reply) => page(request, reply, 'intro'));
  }
  app.get(`${prefix}/assets/verify.css`, (_request, reply) => reply.type('text/css; charset=utf-8').send(STYLE));

  app.get(`${prefix}/auth/login`, (_request, reply) => {
    const flow = startFlow(sessionKey, clock());
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: discordClientId,
      scope: 'identify',
      redirect_uri: redirectUriOf(publicUrl),
      state: flow.state,
      code_challenge: flow.challenge,
      code_challenge_method: 'S256',
      prompt: 'consent',
    });
    return reply
      .header('set-cookie', `${FLOW_COOKIE}=${flow.value}; Max-Age=${FLOW_LIFETIME_SECONDS}; ${COOKIE_ATTRIBUTES}`)
      .redirect(`${AUTHORIZE_URL}?${query}`, 302);
  });

  app.get(`${prefix}/auth/callback`, async (request, reply) => {
    const query = queryOf(request) ?? new URLSearchParams();
    const finishing = verification.finish({ query, cookie: flowCookieOf(request) });
    running.add(finishing);
    try {
      const { result, endFlow } = await finishing;
      if (endFlow) reply.header('set-cookie', `${FLOW_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`);
      return page(request, reply, result);
    } finally {
      running.delete(finishing);
    }
  });

  return app;
}
