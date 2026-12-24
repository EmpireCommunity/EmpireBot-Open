import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

import { createLogger } from '@empirecommunity/bot-core';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { serve } from './serve.js';

const logger = createLogger('test', 'info', { write: () => undefined });
const serving = (healthPort: number, stopRequested: Promise<unknown>) => {
  const app = Fastify();
  const options = { app, host: '127.0.0.1', port: 0, healthPort, database: () => true, logger, stopRequested };
  return { app, done: serve(options) };
};

describe('the start and the stop of web', () => {
  it('closes the public listener when the health port is taken', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    try {
      const { app, done } = serving((taken.address() as AddressInfo).port, new Promise(() => undefined));

      await expect(done).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(app.server.listening).toBe(false);
    } finally {
      taken.close();
    }
  });

  it('closes it when asked to stop', async () => {
    const { app, done } = serving(0, Promise.resolve());

    await done;

    expect(app.server.listening).toBe(false);
  });
});
