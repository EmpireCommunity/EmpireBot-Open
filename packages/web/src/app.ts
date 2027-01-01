import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { coreManifest, errorSummary, type Logger, type WebConfig } from '@empirecommunity/bot-core';
import type { Pool } from '@empirecommunity/bot-db';
import { type Catalogs, createTranslator } from '@empirecommunity/bot-i18n';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

import { clientOf, createClientAddress } from './address.js';
import { AUTHORIZE_URL, type DiscordLogin } from './discord.js';
import { createEdgeCheck } from './edge.js';
import { FLOW_LIFETIME_SECONDS, startFlow } from './flow.js';
import { pageLocale } from './language.js';
import { createLimits } from './limits.js';
import { renderPage, type Result, RESULTS, STYLE } from './pages.js';
import { answerBadConnection, createCountedLog, MAX_CONNECTIONS, securityHeaders, SERVER_OPTIONS } from './port.js';
import { createVerification } from './verification.js';

/**
 * What web serves until the panel is built: the two-factor verification page (docs/contracts/panel.md, "First version:
 * the verification page"). No session, no script, nothing about a server, and no write but the record of a sign-in.
 */

export interface WebAppOptions {
  /** The installed modules; the core's manifest is added here. */
  readonly modules: readonly { readonly manifest: ModuleManifest }[];
  readonly catalogs: Catalogs;
  readonly config: Pick<
    WebConfig,
    'publicUrl' | 'discordClientId' | 'discordRevokeTokens' | 'sessionKey' | 'proxyTrust' | 'edgeAccess'
  >;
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
  const limits = createLimits();
  const limited = createCountedLog(logger, 'verify.rate_limited', clock);
  const refusedByEdge = createCountedLog(logger, 'security.access_denied', clock);
  const { discordRevokeTokens: revokeTokens } = config;
  const verification = createVerification({ ...options, manifests, sessionKey, revokeTokens, limits, limited });
  const addressOf = createClientAddress(config.proxyTrust);
  const clientFrom = (request: FastifyRequest) =>
    clientOf(addressOf(request.socket.remoteAddress ?? '', request.raw.rawHeaders));
  const headers = securityHeaders(publicUrl);
  const edge = config.edgeAccess && createEdgeCheck(config.edgeAccess, clock);
  // With the edge check on, nothing is answered without its token, whatever was asked for.
  const denied = async (request: FastifyRequest): Promise<boolean> => {
    if (!edge || (await edge(request.headers['cf-access-jwt-assertion']))) return false;
    refusedByEdge();
    return true;
  };
  // Callbacks still running: a sign-in ends, its token dealt with, even when the browser left or the process stops.
  const running = new Set<Promise<unknown>>();

  // No logger of the framework: its request log would print the callback address. HEAD consumes nothing.
  const app = Fastify({
    ...SERVER_OPTIONS,
    logger: false,
    exposeHeadRoutes: false,
    clientErrorHandler: answerBadConnection(headers),
    // An address the router cannot read: no hook runs, so the same guard and headers are set here.
    frameworkErrors: (_error, request, reply) => {
      // The reply of this option is typed by schemas that no route here declares.
      const answer = reply as unknown as FastifyReply;
      void denied(request).then((refused) => answer.headers(headers).code(refused ? 403 : 404).send());
    },
  });
  app.server.maxConnections = MAX_CONNECTIONS;

  const page = (request: FastifyRequest, reply: FastifyReply, result: Result) =>
    reply
      .code(RESULTS[result])
      .type('text/html; charset=utf-8')
      .send(renderPage(translator, pageLocale(request.headers['accept-language']), result, prefix));

  const loginRoutes = new Set([`${prefix}/auth/login`, `${prefix}/auth/callback`]);
  const pageRoutes = new Set([prefix, `${prefix}/`, `${prefix}/assets/verify.css`]);
  const tooMany = (request: FastifyRequest, reply: FastifyReply, seconds: number) =>
    page(request, reply.header('retry-after', String(seconds)), 'tooMany');

  app.addHook('onRequest', async (request, reply) => {
    reply.headers(headers);
    if (await denied(request)) return reply.code(403).send();
    if (request.method !== 'GET') return reply.code(404).send();
    const route = request.routeOptions.url ?? '';
    const limit = loginRoutes.has(route) ? limits.login : pageRoutes.has(route) ? limits.page : undefined;
    const wait = limit?.(clientFrom(request), clock()) ?? 0;
    if (wait > 0) {
      limited();
      return tooMany(request, reply, wait);
    }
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
    const finishing = verification.finish({ query, cookie: flowCookieOf(request), from: clientFrom(request) });
    running.add(finishing);
    try {
      const { result, endFlow, retryAfter } = await finishing;
      if (endFlow) reply.header('set-cookie', `${FLOW_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`);
      return retryAfter === undefined ? page(request, reply, result) : tooMany(request, reply, retryAfter);
    } finally {
      running.delete(finishing);
    }
  });

  return app;
}
