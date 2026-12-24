import type { DataField, ModuleData } from '@empirecommunity/bot-contracts';
import { eraseFromCases, eraseServerCases, exportCases, purgeCases } from '@empirecommunity/bot-db';

/** What the moderation module holds about people (docs/contracts/moderation.md, "Tables"). */

const HISTORY = '1 year after closing, and 1 year after an erase or a departure, never while a ban or mute stands';

const field = (column: string, onErase: DataField['onErase'], purpose: string, keepReason?: string): DataField => ({
  table: 'moderation_case',
  column,
  onErase,
  purpose,
  retention: HISTORY,
  ...(keepReason && { keepReason }),
});

export const moderationData: ModuleData = {
  fields: [
    field('target_id', 'keep', 'the history of punishments', 'erasing does not escape a punishment'),
    field('reason', 'keep', 'the history of punishments', 'erasing does not escape a punishment'),
    field('author_id', 'anonymize', 'staff accountability and the punishment limit'),
    field('undo_by', 'anonymize', 'staff accountability'),
    field('undo_reason', 'delete', 'why it was undone'),
  ],
  export: ({ db }, person) => exportCases(db, person),
  erase: (_context, person, at, tx) => eraseFromCases(tx, person, at),
  purge: (_context, now, tx) => purgeCases(tx, now),
  eraseGuild: (_context, guildId, tx) => eraseServerCases(tx, guildId),
};
