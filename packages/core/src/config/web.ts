import { isIP } from 'node:net';

import type { ConfigProblem } from './error.js';
import { type Environment, isSet } from './secrets.js';

/** The keys of the public address and of the web listener (docs/contracts/panel.md, "Configuration"). */

export interface AddressRange {
  readonly address: string;
  readonly prefix: number;
  readonly family: 'ipv4' | 'ipv6';
}

/** Whose word about the address of a client is taken, and in which header. */
export interface ProxyTrust {
  readonly proxies: readonly AddressRange[];
  /** In lower case. */
  readonly header: string;
}

export interface EdgeAccess {
  readonly teamDomain: string;
  readonly audience: string;
}

export interface WebListener {
  readonly discordClientId: string;
  /** False when the login application is shared with other services: revoking ends the authorization for all. */
  readonly discordRevokeTokens: boolean;
  readonly host: string;
  readonly port: number;
  readonly proxyTrust?: ProxyTrust;
  readonly edgeAccess?: EdgeAccess;
}

const value = (env: Environment, key: string): string | undefined => (isSet(env, key) ? env[key] : undefined);

const PATH_PREFIX = /^(\/[A-Za-z0-9._~-]+)*$/;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);

// Written exactly as a browser writes it: the redirect address registered at Discord has to be this one plus a path.
function isPublicUrl(text: string, development: boolean): boolean {
  const url = URL.parse(text);
  if (!url) return false;
  const path = url.pathname === '/' ? '' : url.pathname;
  // Any user, query, fragment or trailing slash makes the two differ.
  if (text !== url.origin + path || !PATH_PREFIX.test(path)) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && development && LOCAL_HOSTS.has(url.hostname);
}

export function readPublicUrl(env: Environment, { required, development }: { required: boolean; development: boolean }) {
  const key = 'PUBLIC_URL';
  const url = value(env, key);
  const problems: ConfigProblem[] = [];
  if (url === undefined && required) problems.push({ key, reason: 'is required' });
  if (url !== undefined && !isPublicUrl(url, development)) {
    const reason = 'must be an https address, with an optional path and without a trailing slash, query or user';
    problems.push({ key, reason });
  }
  return { url, problems };
}

function rangeOf(entry: string): AddressRange | null {
  const [address = '', length, ...rest] = entry.trim().split('/');
  const version = address.includes('%') ? 0 : isIP(address);
  if (version === 0 || rest.length > 0) return null;
  const bits = version === 4 ? 32 : 128;
  const prefix = length === undefined ? bits : /^[0-9]{1,3}$/.test(length) ? Number(length) : -1;
  if (prefix < 0 || prefix > bits) return null;
  return { address, prefix, family: version === 4 ? 'ipv4' : 'ipv6' };
}

// Two keys that mean something only together.
function pairOf(env: Environment, first: string, second: string) {
  const a = value(env, first);
  const b = value(env, second);
  const problems: ConfigProblem[] = [];
  if ((a === undefined) !== (b === undefined)) {
    const [missing, given] = a === undefined ? [first, second] : [second, first];
    problems.push({ key: missing, reason: `is required with ${given}` });
  }
  return { both: a !== undefined && b !== undefined ? ([a, b] as const) : undefined, problems };
}

const HEADER_NAME = /^[A-Za-z0-9-]+$/;

function readProxyTrust(env: Environment) {
  const { both, problems } = pairOf(env, 'TRUSTED_PROXIES', 'CLIENT_ADDRESS_HEADER');
  if (!both) return { trust: undefined, problems };
  const [list, header] = both;
  const proxies = list.split(',').map(rangeOf);
  if (proxies.includes(null)) {
    problems.push({ key: 'TRUSTED_PROXIES', reason: 'must be addresses or CIDR ranges separated by commas' });
  }
  // Every address a trusted proxy would let any visitor say who they are.
  if (proxies.some((range) => range?.prefix === 0)) {
    problems.push({ key: 'TRUSTED_PROXIES', reason: 'must not hold a /0 range' });
  }
  if (!HEADER_NAME.test(header)) problems.push({ key: 'CLIENT_ADDRESS_HEADER', reason: 'must be the name of a header' });
  return { trust: { proxies: proxies.filter((range) => range !== null), header: header.toLowerCase() }, problems };
}

// A host name only: the keys that are trusted are fetched from it over https, at a fixed path.
const HOST_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

function readEdgeAccess(env: Environment) {
  const { both, problems } = pairOf(env, 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUDIENCE');
  if (!both) return { access: undefined, problems };
  const [teamDomain, audience] = both;
  if (!HOST_NAME.test(teamDomain)) {
    problems.push({ key: 'ACCESS_TEAM_DOMAIN', reason: 'must be a host name in lower case, without https://' });
  }
  if (/\s/.test(audience)) problems.push({ key: 'ACCESS_AUDIENCE', reason: 'must not hold spaces' });
  return { access: { teamDomain, audience }, problems };
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8080;
const APPLICATION_ID = /^[0-9]{17,20}$/;

export function readWebListener(env: Environment) {
  const problems: ConfigProblem[] = [];
  const clientId = value(env, 'DISCORD_CLIENT_ID') ?? '';
  if (!APPLICATION_ID.test(clientId)) {
    const reason = clientId === '' ? 'is required' : 'must be the application id';
    problems.push({ key: 'DISCORD_CLIENT_ID', reason });
  }
  const revoke = value(env, 'DISCORD_REVOKE_TOKENS') ?? 'true';
  if (revoke !== 'true' && revoke !== 'false') {
    problems.push({ key: 'DISCORD_REVOKE_TOKENS', reason: 'must be true or false' });
  }
  const host = (value(env, 'WEB_HOST') ?? DEFAULT_HOST).trim();
  if (host === '') problems.push({ key: 'WEB_HOST', reason: 'must be an address or a host name' });
  const text = value(env, 'WEB_PORT') ?? String(DEFAULT_PORT);
  const port = /^[0-9]{1,5}$/.test(text) ? Number(text) : 0;
  if (port < 1 || port > 65_535) problems.push({ key: 'WEB_PORT', reason: 'must be a port number' });
  const proxy = readProxyTrust(env);
  const edge = readEdgeAccess(env);
  const listener: WebListener = {
    discordClientId: clientId,
    discordRevokeTokens: revoke !== 'false',
    host,
    port,
    ...(proxy.trust && { proxyTrust: proxy.trust }),
    ...(edge.access && { edgeAccess: edge.access }),
  };
  return { listener, problems: [...problems, ...proxy.problems, ...edge.problems] };
}
