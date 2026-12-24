import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  ConfigError,
  type DataService,
  mergeTombstones,
  parseTombstones,
  tombstoneFile,
} from '@empirecommunity/bot-core';

/** What the one-shot tombstone command does (docs/contracts/data.md, "Backups"). The file holds ids of people. */

export interface TombstoneArguments {
  readonly command: 'export' | 'apply';
  readonly file: string;
}

export function parseTombstoneArguments(args: readonly string[]): TombstoneArguments {
  const [command, file, ...rest] = args;
  if ((command === 'export' || command === 'apply') && file && rest.length === 0) return { command, file };
  const reason = 'use: export <file> | apply <file>';
  throw new ConfigError('tombstones', [{ key: 'arguments', reason }]);
}

// What an earlier export left: nothing when there is no file. One that cannot be read is never written over.
async function earlier(file: string, now: Date) {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return parseTombstones(text, now);
}

// Written aside under a name of its own, put on disk, then moved into place: an export that fails or is cut off leaves
// the previous file whole.
async function replace(file: string, content: string): Promise<void> {
  const partial = `${file}.${randomUUID()}.partial`;
  try {
    const handle = await open(partial, 'wx', 0o600);
    try {
      // The mode above is cut by the umask.
      await handle.chmod(0o600);
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(partial, file);
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
  // The new name is on disk once its folder is.
  const folder = await open(path.dirname(file), 'r');
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

/** `now` is the database clock: it wrote the times, and it alone says what is past its retention or in the future. */
export async function runTombstones(
  data: Pick<DataService, 'tombstones' | 'applyTombstones' | 'expire'>,
  { command, file }: TombstoneArguments,
  { retentionDays, now }: { readonly retentionDays: number; readonly now: () => Promise<Date> },
): Promise<number> {
  if (command === 'apply') {
    const tombstones = parseTombstones(await readFile(file, 'utf8'), await now());
    await data.applyTombstones(tombstones);
    // A restored server image holds what was past its retention: it goes before the bot starts. Departures wait for
    // the daily purge: who came back after the backup is still marked as gone here, until the bot has synchronized.
    await data.expire();
    return tombstones.length;
  }
  const current = await data.tombstones();
  const at = await now();
  const tombstones = mergeTombstones(await earlier(file, at), current, { retentionDays, now: at });
  const content = tombstoneFile(tombstones);
  // A file that "apply" would refuse never takes the place of one that it reads.
  parseTombstones(content, at);
  await replace(file, content);
  return tombstones.length;
}
