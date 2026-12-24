import type { ModuleData } from '@empirecommunity/bot-contracts';
import { deleteDepartedGreetings, deleteGreetings, deleteServerGreetings, loadGreetings } from '@empirecommunity/bot-db';

/** What the sample module holds about people: how often each member used its command. */
export const sampleData: ModuleData = {
  fields: [
    {
      table: 'sample_greeting',
      column: 'user_id',
      purpose: 'exercises the member data flow',
      retention: 'while in the server, then the grace period',
      onErase: 'delete',
    },
  ],
  async export({ db }, person) {
    const records = await loadGreetings(db, person);
    return records.length === 0 ? [] : [{ name: 'greetings', records }];
  },
  erase: async (_context, person, _at, tx) => ({ deleted: await deleteGreetings(tx, person), anonymized: 0 }),
  purge: async (_context, now, tx) => ({ deleted: await deleteDepartedGreetings(tx, now), anonymized: 0 }),
  eraseGuild: (_context, guildId, tx) => deleteServerGreetings(tx, guildId),
};
