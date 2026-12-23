import { chmod, readFile, rename, writeFile } from 'node:fs/promises';

import { ConfigError, type DataService, parseTombstones, tombstoneFile } from '@empirecommunity/bot-core';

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

export async function runTombstones(
  data: Pick<DataService, 'tombstones' | 'applyTombstones'>,
  { command, file }: TombstoneArguments,
): Promise<number> {
  if (command === 'apply') {
    const tombstones = parseTombstones(await readFile(file, 'utf8'));
    await data.applyTombstones(tombstones);
    return tombstones.length;
  }
  const tombstones = await data.tombstones();
  // Written aside and moved into place: an export that fails leaves the previous file whole.
  const partial = `${file}.partial`;
  await writeFile(partial, tombstoneFile(tombstones), { mode: 0o600 });
  // The mode above applies to a new file only.
  await chmod(partial, 0o600);
  await rename(partial, file);
  return tombstones.length;
}
