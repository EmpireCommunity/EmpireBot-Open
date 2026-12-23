import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { exitCodeFor } from '@empirecommunity/bot-core';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { parseTombstoneArguments, runTombstones } from './tombstone-file.js';

const folder = mkdtempSync(path.join(tmpdir(), 'tombstones-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const entry = {
  guildId: '100000000000000001',
  userId: '200000000000000001',
  scope: 'member' as const,
  at: '2026-01-02 03:04:05.123456+00',
};
const service = () => ({ tombstones: vi.fn(async () => [entry]), applyTombstones: vi.fn(async () => undefined) });

describe('the tombstone file', () => {
  it('is written for its owner alone, and read back as it was written', async () => {
    const file = path.join(folder, 'tombstones.json');
    writeFileSync(file, 'previous', { mode: 0o644 });
    const data = service();

    await runTombstones(data, { command: 'export', file });
    await runTombstones(data, { command: 'apply', file });

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(data.applyTombstones).toHaveBeenCalledWith([entry]);
  });

  it.each([
    ['not JSON', 'nothing'],
    ['another shape', '{"version":1,"tombstones":[{"guildId":"1"}]}'],
    ['an id that is not one', JSON.stringify({ version: 1, tombstones: [{ ...entry, userId: '1 OR 1=1' }] })],
    ['a server-wide entry', JSON.stringify({ version: 1, tombstones: [{ ...entry, scope: 'server' }] })],
  ])('erases nothing when the file is %s, and repeats none of it', async (_, content) => {
    const file = path.join(folder, 'bad.json');
    writeFileSync(file, content);
    const data = service();

    await expect(runTombstones(data, { command: 'apply', file })).rejects.toThrow('not a tombstone file');

    expect(data.applyTombstones).not.toHaveBeenCalled();
  });

  it('leaves the previous file when the export fails', async () => {
    const file = path.join(folder, 'kept.json');
    writeFileSync(file, 'previous');
    const data = { ...service(), tombstones: vi.fn(async () => Promise.reject(new Error('no database'))) };

    await expect(runTombstones(data, { command: 'export', file })).rejects.toThrow('no database');

    expect(readFileSync(file, 'utf8')).toBe('previous');
  });

  it.each([[[]], [['export']], [['drop', 'x']], [['apply', 'x', 'y']]])('refuses the arguments %o', (args) => {
    let error: unknown;
    try {
      parseTombstoneArguments(args);
    } catch (caught) {
      error = caught;
    }

    expect(exitCodeFor(error)).toBe(78);
  });
});
