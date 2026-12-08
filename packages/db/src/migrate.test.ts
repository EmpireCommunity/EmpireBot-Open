import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { runMigrations } from './migrate.js';

const directory = mkdtempSync(path.join(tmpdir(), 'migrate-test-'));
writeFileSync(path.join(directory, '0001_broken.sql'), 'BROKEN');
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const failure = (code: string) => Object.assign(new Error('refused'), { code });

describe('applying a migration', () => {
  it('reports the failed file even when the rollback fails too', async () => {
    // A connection lost in the middle of a file refuses the rollback as well.
    const client = {
      query: async (sql: string) => {
        if (sql === 'BROKEN') throw failure('57P01');
        if (sql === 'ROLLBACK') throw failure('08006');
        return { rows: [] };
      },
    };

    await expect(runMigrations(client as never, [{ name: 'shared', directory }])).rejects.toMatchObject({
      code: 'sql_failed',
      context: { series: 'shared', number: 1, sqlState: '57P01' },
    });
  });
});
