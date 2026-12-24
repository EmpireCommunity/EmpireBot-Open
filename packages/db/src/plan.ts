import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface MigrationSeries {
  readonly name: string;
  readonly directory: string;
}

export interface MigrationId {
  readonly series: string;
  readonly number: number;
}

export interface Migration extends MigrationId {
  readonly file: string;
  readonly sql: string;
  readonly checksum: string;
  readonly requires: readonly MigrationId[];
}

/** The files of one series, as read from its folder. */
export interface SeriesFiles {
  readonly name: string;
  readonly files: readonly Migration[];
}

export interface AppliedMigration extends MigrationId {
  readonly checksum: string;
}

export type MigrationProblem =
  | 'invalid_series'
  | 'duplicate_series'
  | 'invalid_file_name'
  | 'invalid_requirement'
  | 'duplicate_number'
  | 'missing_file'
  | 'checksum_mismatch'
  | 'out_of_order'
  | 'unmet_requirement'
  | 'sql_failed';

export class MigrationError extends Error {
  readonly code: MigrationProblem;
  readonly context: Readonly<Record<string, string | number>>;

  constructor(code: MigrationProblem, context: Readonly<Record<string, string | number>>) {
    super(`migration refused: ${code} ${JSON.stringify(context)}`);
    this.name = 'MigrationError';
    this.code = code;
    this.context = context;
  }
}

export const SHARED_SERIES = 'shared';
// "sample" is the series of the sample module this repository ships.
const SERIES_NAME = /^(shared|sample|x-[a-z0-9]+(-[a-z0-9]+)*)$/;
const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
const REQUIRES_LINE = /^--[ \t]*requires:.*$/gm;
const REQUIREMENT = /^--[ \t]*requires:[ \t]*(shared|x-[a-z0-9-]+)\/(\d{4})[ \t]*$/;

const idOf = ({ series, number }: MigrationId) => `${series}/${String(number).padStart(4, '0')}`;

function parseRequirements(sql: string, file: string): MigrationId[] {
  return (sql.match(REQUIRES_LINE) ?? []).map((line) => {
    const match = REQUIREMENT.exec(line.trimEnd());
    if (!match?.[1] || !match[2]) throw new MigrationError('invalid_requirement', { file });
    return { series: match[1], number: Number(match[2]) };
  });
}

function readFile(series: MigrationSeries, file: string): Migration {
  const match = FILE_NAME.exec(file);
  if (!match) throw new MigrationError('invalid_file_name', { series: series.name, file });
  const sql = readFileSync(path.join(series.directory, file), 'utf8');
  return {
    series: series.name,
    number: Number(match[1]),
    file,
    sql,
    checksum: createHash('sha256').update(sql).digest('hex'),
    requires: parseRequirements(sql, file),
  };
}

/** The files of a series, in number order. */
export function readSeries(series: MigrationSeries): SeriesFiles {
  if (!SERIES_NAME.test(series.name)) throw new MigrationError('invalid_series', { series: series.name });
  const migrations = readdirSync(series.directory)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => readFile(series, file))
    .sort((a, b) => a.number - b.number);
  const duplicate = migrations.find((migration, index) => migrations[index - 1]?.number === migration.number);
  if (duplicate) throw new MigrationError('duplicate_number', { series: series.name, number: duplicate.number });
  return { name: series.name, files: migrations };
}

/** Files not applied yet, after checking that what was applied is still there and unchanged. */
function pendingOf({ name, files }: SeriesFiles, applied: readonly AppliedMigration[]): Migration[] {
  const records = applied.filter(({ series }) => series === name);
  for (const record of records) {
    const file = files.find(({ number }) => number === record.number);
    const context = { series: record.series, number: record.number };
    if (!file) throw new MigrationError('missing_file', context);
    if (file.checksum !== record.checksum) throw new MigrationError('checksum_mismatch', context);
  }
  const last = Math.max(-1, ...records.map(({ number }) => number));
  const pending = files.filter(({ number }) => !records.some((record) => record.number === number));
  const early = pending.find(({ number }) => number < last);
  if (early) throw new MigrationError('out_of_order', { series: early.series, number: early.number });
  return pending;
}

/**
 * The order in which to apply what is pending. Series are interleaved: a downstream file runs as soon as what it
 * requires is in, before shared moves further (docs/contracts/packages.md, section 6). History of a series that is not
 * listed is left alone: another host may own it.
 */
export function planMigrations(series: readonly SeriesFiles[], applied: readonly AppliedMigration[]): Migration[] {
  const repeated = series.find(({ name }, index) => series.findIndex((other) => other.name === name) !== index);
  if (repeated) throw new MigrationError('duplicate_series', { series: repeated.name });
  const downstreamFirst = [...series].sort(
    (a, b) => Number(a.name === SHARED_SERIES) - Number(b.name === SHARED_SERIES),
  );
  const queues = downstreamFirst.map((files) => pendingOf(files, applied));
  const done = new Set(applied.map(idOf));
  const plan: Migration[] = [];
  for (;;) {
    const ready = queues.find((queue) => queue[0]?.requires.every((required) => done.has(idOf(required))));
    const next = ready?.shift();
    if (!next) break;
    done.add(idOf(next));
    plan.push(next);
  }
  const blocked = queues.find((queue) => queue.length > 0)?.[0];
  if (blocked) throw new MigrationError('unmet_requirement', { series: blocked.series, number: blocked.number });
  return plan;
}
