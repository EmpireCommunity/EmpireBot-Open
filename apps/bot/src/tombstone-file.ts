import { chmod, readFile, rename, writeFile } from 'node:fs/promises';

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

export async function runTombstones(
  data: Pick<DataService, 'tombstones' | 'applyTombstones'>,
  { command, file }: TombstoneArguments,
  { retentionDays, now = () => new Date() }: { readonly retentionDays: number; readonly now?: () => Date },
): Promise<number> {
  if (command === 'apply') {
    const tombstones = parseTombstones(await readFile(file, 'utf8'));
    await data.applyTombstones(tombstones);
    return tombstones.length;
  }
  const current = await data.tombstones();
  const at = now();
  const tombstones = mergeTombstones(await earlier(file, at), current, { retentionDays, now: at });
  // Written aside and moved into place: an export that fails leaves the previous file whole.
  const partial = `${file}.partial`;
  await writeFile(partial, tombstoneFile(tombstones), { mode: 0o600 });
  // The mode above applies to a new file only.
  await chmod(partial, 0o600);
  await rename(partial, file);
  return tombstones.length;
}
