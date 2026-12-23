// The built gateway against the real discord.js and a local server that answers /gateway/bot and refuses the upgrade.
// A process of its own: the shard the library leaves behind keeps trying until the process ends.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

import { exitCodeFor, Secret } from '../../packages/core/dist/index.js';
import { createBotApp } from '../../packages/gateway/dist/index.js';
import { createTranslator, readCatalogs, sharedCatalogDirectory } from '../../packages/i18n/dist/index.js';

const { Client } = createRequire(new URL('../../packages/gateway/dist/index.js', import.meta.url))('discord.js');

let upgrades = 0;

/** @param {Record<string, unknown>} result */
function report(result) {
  process.stdout.write(`${JSON.stringify({ ...result, upgrades })}\n`, () => process.exit(0));
}

const server = createServer((_request, response) => {
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const limit = { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 };
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ url: `ws://127.0.0.1:${port}`, shards: 1, session_start_limit: limit }));
});
server.on('upgrade', (_request, socket) => {
  upgrades += 1;
  socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
});

server.listen(0, '127.0.0.1', () => {
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const nothing = () => undefined;
  const app = createBotApp({
    modules: [],
    translator: createTranslator(readCatalogs([sharedCatalogDirectory])),
    ports: {
      isBlocked: async () => false,
      isModuleEnabled: async () => true,
      authorize: async () => ({ allowed: false, reasonKey: 'errors.denied' }),
      checkCooldown: async () => ({ allowed: true }),
      resolveLocale: async () => ({ member: 'en', guild: 'en', gender: null }),
    },
    // No interaction and no notice reaches a bot that never connects.
    services: /** @type {import('../../packages/gateway/src/core-commands.js').CoreServices} */ (
      /** @type {unknown} */ ({ preferences: { save: async () => undefined } })
    ),
    alerts: { deliver: async () => undefined, lost: () => undefined },
    logger: {
      debug: nothing,
      info: nothing,
      // Reaching the in-process retry means the app no longer sees that the library has made its shards.
      warn: (event) => {
        if (event === 'gateway.login_failed') report({ retriedInProcess: true });
      },
      error: nothing,
      fatal: nothing,
    },
    token: new Secret('synthetic-token'),
    allowedGuildIds: [],
    // The connection fails before any event: only the mark before the login is written.
    mirror: /** @type {import('../../packages/contracts/src/mirror.js').MirrorStore} */ (
      /** @type {unknown} */ ({ markAllStale: async () => undefined })
    ),
    createClient: (options) => new Client({ ...options, rest: { api: `http://127.0.0.1:${port}/api` } }),
  });
  app.fatal.catch((error) => report({ exitCode: exitCodeFor(error), message: error.message }));
  void app.start();
});
