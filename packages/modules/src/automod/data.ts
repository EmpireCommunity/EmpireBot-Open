import type { ModuleData } from '@empirecommunity/bot-contracts';
import { eraseFromAutomodState, eraseServerAutomodState, exportAutomodState } from '@empirecommunity/bot-db';

/** What automod holds about people (docs/contracts/data.md, "Tables of messages"). */
export const automodData: ModuleData = {
  fields: [
    {
      table: 'automod_state',
      column: 'ban_saved_by',
      onErase: 'anonymize',
      purpose: 'accountability for the ban action',
      retention: 'while that action stands',
    },
  ],
  export: ({ db }, person) => exportAutomodState(db, person),
  erase: (_context, person, _at, tx) => eraseFromAutomodState(tx, person),
  purge: async () => ({ deleted: 0, anonymized: 0 }),
  eraseGuild: (_context, guildId, tx) => eraseServerAutomodState(tx, guildId),
};
