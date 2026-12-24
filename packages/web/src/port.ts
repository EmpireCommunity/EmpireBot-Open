import type { Socket } from 'node:net';

import type { Logger } from '@empirecommunity/bot-core';

/** What guards the public port (docs/contracts/panel.md, "Headers" and "Limits"). */

/** Headers of at most 16 KiB within 10 s, and a request that ends after 60 s. */
export const SERVER_OPTIONS = {
  http: { maxHeaderSize: 16 * 1024, headersTimeout: 10_000, connectionsCheckingInterval: 1000 },
  requestTimeout: 60_000,
  connectionTimeout: 60_000,
  // Fastify's own answer while stopping carries no headers: a request on a connection still open is served as any other.
  return503OnClosing: false,
} as const;

export const MAX_CONNECTIONS = 512;

/** Those of every response. */
export function securityHeaders(publicUrl: string): Readonly<Record<string, string>> {
  return {
    'content-security-policy':
      "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'cross-origin-opener-policy': 'same-origin',
    ...(publicUrl.startsWith('https:') && { 'strict-transport-security': 'max-age=31536000' }),
  };
}

const STATUS_OF: Readonly<Record<string, string>> = {
  ERR_HTTP_REQUEST_TIMEOUT: '408 Request Timeout',
  HPE_HEADER_OVERFLOW: '431 Request Header Fields Too Large',
};

/** A request Node could not read: an empty answer with the same headers, and the connection ends. */
export function answerBadConnection(headers: Readonly<Record<string, string>>) {
  return (error: NodeJS.ErrnoException, socket: Socket): void => {
    if (error.code === 'ECONNRESET' || !socket.writable) {
      socket.destroy();
      return;
    }
    const status = STATUS_OF[error.code ?? ''] ?? '400 Bad Request';
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
    socket.end(`HTTP/1.1 ${status}\r\n${[...lines, 'content-length: 0', 'connection: close'].join('\r\n')}\r\n\r\n`);
  };
}

/** How many were refused, written at most once a minute under `event`: whose they were is not. */
export function createCountedLog(logger: Logger, event: string, clock: () => number) {
  let count = 0;
  let written = Number.NEGATIVE_INFINITY;
  return (): void => {
    count += 1;
    const now = clock();
    if (now - written < 60_000) return;
    logger.warn(event, { count });
    count = 0;
    written = now;
  };
}
