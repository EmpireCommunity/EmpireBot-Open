import type { Person } from '@empirecommunity/bot-contracts';

/** The one way to build the filter of a person's rows, shared by every erase hook (docs/contracts/data.md). */

const ID = /^[0-9]{1,20}$/;
const COLUMN = /^[a-z][a-z0-9_]{0,62}$/;

export interface PersonFilter {
  /** Starts at $1. */
  readonly where: string;
  readonly values: readonly string[];
}

/**
 * Never without the person, and never without the server unless the table has none: it throws rather than build a
 * filter that would reach anyone else's rows.
 */
export function personFilter(
  { guildId, userId }: Person,
  { column = 'user_id', perServer = true }: { readonly column?: string; readonly perServer?: boolean } = {},
): PersonFilter {
  if (!ID.test(userId) || (perServer && !ID.test(guildId)) || !COLUMN.test(column)) {
    throw new Error('refused to build a filter that does not name one member');
  }
  return perServer
    ? { where: `guild_id = $1 AND ${column} = $2`, values: [guildId, userId] }
    : { where: `${column} = $1`, values: [userId] };
}
