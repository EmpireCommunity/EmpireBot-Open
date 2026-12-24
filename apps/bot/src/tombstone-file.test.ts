import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { exitCodeFor } from '@empirecommunity/bot-core';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { parseTombstoneArguments, runTombstones } from './tombstone-file.js';

// What reaches the disk, in order: each sync, and each rename.
const steps = vi.hoisted((): string[] => []);
// What another process does to the target just before the new file takes its place.
const before = vi.hoisted((): { rename?: () => void } => ({}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    async open(...args: Parameters<typeof real.open>) {
      const handle = await real.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = () => {
        steps.push(`sync ${String(args[0])}`);
        return sync();
      };
      return handle;
    },
    async rename(...args: Parameters<typeof real.rename>) {
      steps.push(`rename ${String(args[0])}`);
      before.rename?.();
      await real.rename(...args);
    },
  };
});

const folder = mkdtempSync(path.join(tmpdir(), 'tombstones-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const entry = {
  guildId: '100000000000000001',
  userId: '200000000000000001',
  scope: 'member' as const,
  at: '2026-01-02 03:04:05.123456+00',
};
const service = (entries = [entry]) => ({
  tombstones: vi.fn(async () => entries),
  applyTombstones: vi.fn(async () => undefined),
  expire: vi.fn(async () => undefined),
});
// Kept 45 days from a time of its own, so that no test depends on when it runs.
const options = { retentionDays: 45, now: async () => new Date('2026-01-10T00:00:00Z') };
const of = (userId: string, at: string) => ({ ...entry, userId, at });

describe('the tombstone file', () => {
  it('is written for its owner alone, and read back as it was written', async () => {
    const file = path.join(folder, 'tombstones.json');
    writeFileSync(file, '{"version":1,"tombstones":[]}', { mode: 0o644 });
    const data = service();

    await runTombstones(data, { command: 'export', file }, options);
    await runTombstones(data, { command: 'apply', file }, options);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(data.applyTombstones).toHaveBeenCalledWith([entry]);
    expect(data.expire).toHaveBeenCalledOnce();
  });

  it.each([
    ['not JSON', 'nothing'],
    ['another shape', '{"version":1,"tombstones":[{"guildId":"1"}]}'],
    ['an id that is not one', JSON.stringify({ version: 1, tombstones: [{ ...entry, userId: '1 OR 1=1' }] })],
    ['a server-wide entry', JSON.stringify({ version: 1, tombstones: [{ ...entry, scope: 'server' }] })],
    ['an id past the range', JSON.stringify({ version: 1, tombstones: [of('9223372036854775808', entry.at)] })],
    ['a day that does not exist', JSON.stringify({ version: 1, tombstones: [of('1', '2026-02-30 00:00:00+00')] })],
    ['an hour that does not exist', JSON.stringify({ version: 1, tombstones: [of('1', '2026-01-02 24:00:00+00')] })],
  ])('erases nothing when the file is %s, and repeats none of it', async (_, content) => {
    const file = path.join(folder, 'bad.json');
    writeFileSync(file, content);
    const data = service();

    await expect(runTombstones(data, { command: 'apply', file }, options)).rejects.toThrow('not a tombstone file');
    // Nor is it written over: it may hold the only copy of a deletion.
    await expect(runTombstones(data, { command: 'export', file }, options)).rejects.toThrow('not a tombstone file');

    expect(data.applyTombstones).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(content);
  });

  it('names a time in the future by a code of its own, and leaves the file as it was', async () => {
    const file = path.join(folder, 'future.json');
    const content = JSON.stringify({ version: 1, tombstones: [entry, of('1', '2999-01-01 00:00:00+00')] });
    writeFileSync(file, content);
    const data = service();
    const refused = { code: 'tombstone_in_future' };

    await expect(runTombstones(data, { command: 'apply', file }, options)).rejects.toMatchObject(refused);
    await expect(runTombstones(data, { command: 'export', file }, options)).rejects.toMatchObject(refused);

    expect(data.applyTombstones).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(content);
  });

  it('keeps the deletions of the file that the database lost, each once, and drops the expired ones', async () => {
    const file = path.join(folder, 'merged.json');
    const newer = of('1', '2026-01-09 00:00:00.5+00');
    const expired = of('2', '2025-11-25 23:59:59+00');
    const oldest = of('3', '2025-11-26 00:00:01+00');
    writeFileSync(file, JSON.stringify({ version: 1, tombstones: [newer, expired, entry] }));
    // The same instant as `entry`, written by a database in another time zone.
    const same = of(entry.userId, '2026-01-02 00:04:05.123456-03');

    expect(await runTombstones(service([oldest, same]), { command: 'export', file }, options)).toBe(3);

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, tombstones: [oldest, same, newer] });
  });

  it('leaves the previous file when the export fails', async () => {
    const file = path.join(folder, 'kept.json');
    writeFileSync(file, 'previous');
    const data = { ...service(), tombstones: vi.fn(async () => Promise.reject(new Error('no database'))) };

    await expect(runTombstones(data, { command: 'export', file }, options)).rejects.toThrow('no database');

    expect(readFileSync(file, 'utf8')).toBe('previous');
  });

  it('is on disk under a name of its own before it takes the place of the file, and then its folder is', async () => {
    const file = path.join(folder, 'synced.json');
    const exports: string[] = [];
    for (let run = 0; run < 2; run += 1) {
      steps.length = 0;
      await runTombstones(service(), { command: 'export', file }, options);

      const partial = steps[0]?.replace('sync ', '') ?? '';
      expect(steps).toEqual([`sync ${partial}`, `rename ${partial}`, `sync ${folder}`]);
      exports.push(partial);
    }

    expect(new Set([file, ...exports]).size).toBe(3);
  });

  it('is all that is read: what an export left unfinished stays aside', async () => {
    const file = path.join(folder, 'whole.json');
    writeFileSync(`${file}.partial`, 'half of a fi');
    const data = service();

    await runTombstones(data, { command: 'export', file }, options);
    await runTombstones(data, { command: 'apply', file }, options);

    expect(data.applyTombstones).toHaveBeenCalledWith([entry]);
    expect(readFileSync(`${file}.partial`, 'utf8')).toBe('half of a fi');
  });

  it('is not replaced by content that "apply" would refuse, and nothing is left aside', async () => {
    const file = path.join(folder, 'refused.json');
    const previous = JSON.stringify({ version: 1, tombstones: [entry] });
    writeFileSync(file, previous);
    const files = readdirSync(folder);
    const data = service([of('1', '2999-01-01 00:00:00+00')]);

    await expect(runTombstones(data, { command: 'export', file }, options)).rejects.toMatchObject({
      code: 'tombstone_in_future',
    });

    expect(readFileSync(file, 'utf8')).toBe(previous);
    expect(readdirSync(folder)).toEqual(files);
  });

  it('leaves nothing aside when the new file cannot take the place of the target, a folder by then', async () => {
    const target = path.join(folder, 'a-folder.json');
    before.rename = () => mkdirSync(target);
    const files = readdirSync(folder);

    try {
      await expect(runTombstones(service(), { command: 'export', file: target }, options)).rejects.toMatchObject({
        code: 'EISDIR',
      });
    } finally {
      delete before.rename;
    }

    expect(readdirSync(folder).sort()).toEqual([...files, 'a-folder.json'].sort());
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
