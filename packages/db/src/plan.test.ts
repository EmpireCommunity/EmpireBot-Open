import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { type AppliedMigration, type Migration, planMigrations, readSeries, type SeriesFiles } from './plan.js';

const folders: string[] = [];
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

function series(name: string, files: Record<string, string>): SeriesFiles {
  const directory = mkdtempSync(path.join(tmpdir(), 'plan-test-'));
  folders.push(directory);
  for (const [file, sql] of Object.entries(files)) writeFileSync(path.join(directory, file), sql);
  return readSeries({ name, directory });
}

const shared = () =>
  series('shared', { '0002_b.sql': 'SELECT 2;', '0001_a.sql': 'SELECT 1;', '0003_c.sql': 'SELECT 3;' });
const ids = (plan: Migration[]) => plan.map(({ series: name, number }) => `${name}/${number}`);
const applied = ({ files }: SeriesFiles, count: number): AppliedMigration[] =>
  files.slice(0, count).map(({ series: name, number, checksum }) => ({ series: name, number, checksum }));

describe('migration plan', () => {
  it('applies pending files in number order and nothing twice', () => {
    const files = shared();

    expect(ids(planMigrations([files], []))).toEqual(['shared/1', 'shared/2', 'shared/3']);
    expect(ids(planMigrations([files], applied(files, 2)))).toEqual(['shared/3']);
    expect(planMigrations([files], applied(files, 3))).toEqual([]);
  });

  it('interleaves a downstream series as soon as its requirement is in', () => {
    const downstream = series('x-games', { '0001_a.sql': '-- requires: shared/0002\nSELECT 1;' });

    expect(ids(planMigrations([shared(), downstream], []))).toEqual(['shared/1', 'shared/2', 'x-games/1', 'shared/3']);
  });

  it('refuses a changed applied file', () => {
    const files = shared();
    const history = [{ series: 'shared', number: 1, checksum: 'another' }];

    expect(() => planMigrations([files], history)).toThrow(expect.objectContaining({ code: 'checksum_mismatch' }));
  });

  it.each([
    ['an applied file that is gone', [{ series: 'shared', number: 9, checksum: 'x' }], 'missing_file'],
    ['a new file below one already applied', applied(shared(), 3).slice(2), 'out_of_order'],
  ])('refuses %s', (_, history, code) => {
    expect(() => planMigrations([shared()], history)).toThrow(expect.objectContaining({ code }));
  });

  it('refuses when a listed series with history has no files left', () => {
    const history = applied(shared(), 1);

    expect(() => planMigrations([series('shared', {})], history)).toThrow(
      expect.objectContaining({ code: 'missing_file' }),
    );
  });

  it('refuses the same series twice and leaves the history of an unlisted one alone', () => {
    const history = [{ series: 'x-other', number: 1, checksum: 'x' }];

    expect(() => planMigrations([shared(), shared()], [])).toThrow(
      expect.objectContaining({ code: 'duplicate_series' }),
    );
    expect(planMigrations([shared()], history)).toHaveLength(3);
  });

  it('refuses a requirement nothing satisfies', () => {
    const downstream = series('x-games', { '0001_a.sql': '-- requires: shared/0042\nSELECT 1;' });

    expect(() => planMigrations([shared(), downstream], [])).toThrow(
      expect.objectContaining({ code: 'unmet_requirement' }),
    );
  });

  it.each([
    ['a repeated number', 'shared', { '0001_a.sql': '', '0001_b.sql': '' }, 'duplicate_number'],
    ['a file named otherwise', 'shared', { 'first.sql': '' }, 'invalid_file_name'],
    ['a requirement it cannot read', 'shared', { '0001_a.sql': '-- requires: shared 1' }, 'invalid_requirement'],
    ['a downstream series without the x- prefix', 'games', { '0001_a.sql': '' }, 'invalid_series'],
  ])('refuses %s', (_, name, files, code) => {
    expect(() => series(name, files)).toThrow(expect.objectContaining({ code }));
  });
});
