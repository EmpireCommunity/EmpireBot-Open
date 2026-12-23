import type { Tombstone } from '@empirecommunity/bot-db';
import { z } from 'zod';

/** The file that keeps deletions apart from the backups (docs/contracts/data.md, "Backups"). */

const ID = z.string().regex(/^[0-9]{1,20}$/);
// As the database writes a time.
const AT = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/);

const fileSchema = z.strictObject({
  version: z.literal(1),
  tombstones: z.array(z.strictObject({ guildId: ID, userId: ID, scope: z.literal('member'), at: AT })),
});

export class TombstoneFileError extends Error {
  readonly code = 'invalid_tombstone_file';

  constructor() {
    super('this is not a tombstone file');
    this.name = 'TombstoneFileError';
  }
}

export const tombstoneFile = (tombstones: readonly Tombstone[]): string =>
  `${JSON.stringify({ version: 1, tombstones })}\n`;

/** The whole file is checked before anything is erased. Its content is never repeated in an error. */
export function parseTombstones(text: string): Tombstone[] {
  try {
    return fileSchema.parse(JSON.parse(text)).tombstones;
  } catch {
    throw new TombstoneFileError();
  }
}
