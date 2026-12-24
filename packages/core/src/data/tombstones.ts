import { loadMessageLogRetentionDays, type Tombstone } from '@empirecommunity/bot-db';
import { z } from 'zod';

import { ConfigError } from '../config/error.js';

/** The file that keeps deletions apart from the backups (docs/contracts/data.md, "Backups"). */

const MAX_BIGINT = 9_223_372_036_854_775_807n;
const DAY_MICROSECONDS = 86_400_000_000n;
// How far ahead of this clock a time may be: the database that wrote it has its own.
const CLOCK_SKEW_MICROSECONDS = 5n * 60n * 1_000_000n;

// As the database writes a time.
const AT = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?([+-])(\d{2})(?::(\d{2}))?$/;

// Microseconds since 1970, or null for what is not a time that exists.
function microsecondsOf(at: string): bigint | null {
  const match = AT.exec(at);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction = '', sign, hours, minutes = '0'] = match;
  const local = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  // Date.UTC carries over what is out of range: a time that does not come back as written does not exist.
  if (new Date(local).toISOString().slice(0, 19) !== `${year}-${month}-${day}T${hour}:${minute}:${second}`) return null;
  if (Number(hours) > 15 || Number(minutes) > 59) return null;
  const offset = (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000;
  return BigInt(local - offset) * 1000n + BigInt(fraction.padEnd(6, '0'));
}

const microsecondsOfNow = (now: Date): bigint => BigInt(now.getTime()) * 1000n;

/** The time of a tombstone, to the millisecond. */
export function instantOf(at: string): Date {
  const microseconds = microsecondsOf(at);
  if (microseconds === null) throw new TombstoneFileError();
  return new Date(Number(microseconds / 1000n));
}

const id = z.string().refine((value) => /^[0-9]{1,19}$/.test(value) && BigInt(value) <= MAX_BIGINT);

const at = z.string().refine((value) => microsecondsOf(value) !== null);

const fileSchema = z.strictObject({
  version: z.literal(1),
  tombstones: z.array(z.strictObject({ guildId: id, userId: id, scope: z.literal('member'), at })),
});

const PROBLEMS = {
  invalid_tombstone_file: 'this is not a tombstone file',
  tombstone_in_future: 'a tombstone is dated in the future',
} as const;

export class TombstoneFileError extends Error {
  readonly code: keyof typeof PROBLEMS;

  constructor(code: keyof typeof PROBLEMS = 'invalid_tombstone_file') {
    super(PROBLEMS[code]);
    this.code = code;
    this.name = 'TombstoneFileError';
  }
}

export const tombstoneFile = (tombstones: readonly Tombstone[]): string =>
  `${JSON.stringify({ version: 1, tombstones })}\n`;

/** The whole file is checked before anything is erased. Its content is never repeated in an error. */
export function parseTombstones(text: string, now = new Date()): Tombstone[] {
  let tombstones: Tombstone[];
  try {
    tombstones = fileSchema.parse(JSON.parse(text)).tombstones;
  } catch {
    throw new TombstoneFileError();
  }
  const latest = microsecondsOfNow(now) + CLOCK_SKEW_MICROSECONDS;
  if (tombstones.some((entry) => (microsecondsOf(entry.at) ?? 0n) > latest)) {
    throw new TombstoneFileError('tombstone_in_future');
  }
  return tombstones;
}

/**
 * What an export writes over a file it already made: every deletion of the file and of the database, each once, without
 * those past the time they are kept. A database restored from a backup lacks the newer ones, which only the file has.
 */
export function mergeTombstones(
  kept: readonly Tombstone[],
  current: readonly Tombstone[],
  { retentionDays, now }: { readonly retentionDays: number; readonly now: Date },
): Tombstone[] {
  const cutoff = microsecondsOfNow(now) - BigInt(retentionDays) * DAY_MICROSECONDS;
  const merged = new Map<string, { readonly time: bigint; readonly entry: Tombstone }>();
  for (const entry of [...kept, ...current]) {
    const time = microsecondsOf(entry.at);
    if (time === null) throw new TombstoneFileError();
    if (time > cutoff) merged.set(`${entry.guildId}:${entry.userId}:${entry.scope}:${time}`, { time, entry });
  }
  return [...merged.values()].sort((a, b) => Number(a.time - b.time)).map(({ entry }) => entry);
}

/**
 * A deletion has to be remembered longer than any message it covers can stay (docs/contracts/runtime.md): else what a
 * member deleted could be stored again from a late event. Refuses the start.
 */
export async function checkTombstonePeriod(db: Parameters<typeof loadMessageLogRetentionDays>[0], days: number) {
  if (days >= (await loadMessageLogRetentionDays(db)) + 1) return;
  const reason = 'must be at least MESSAGE_LOG_RETENTION_DAYS plus 1';
  throw new ConfigError('bot', [{ key: 'TOMBSTONE_RETENTION_DAYS', reason }]);
}
