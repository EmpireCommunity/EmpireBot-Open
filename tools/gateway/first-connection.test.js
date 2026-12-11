// The exit on a failed first connection rests on when discord.js makes its shards: pinned against the real library.
// `pnpm test` builds first; the child loads the built packages.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const CHILD = fileURLToPath(new URL('./first-connection.child.js', import.meta.url));

test('a refused upgrade on the first connection ends the process with exit 1, after one attempt', () => {
  const child = spawnSync(process.execPath, [CHILD], { env: {}, encoding: 'utf8', timeout: 20_000 });

  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({ exitCode: 1, message: 'the gateway connection failed', upgrades: 1 });
}, 30_000);
