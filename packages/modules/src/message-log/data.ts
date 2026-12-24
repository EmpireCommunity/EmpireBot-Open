import type { DataField, ModuleData } from '@empirecommunity/bot-contracts';
import {
  eraseFromMessageLog,
  eraseServerMessageLog,
  expireMessageLog,
  exportMessageLog,
  purgeMessageLog,
} from '@empirecommunity/bot-db';

/** What the message log holds about people (docs/contracts/data.md, "Tables of messages"). */

const PURPOSE = 'let staff see what a removed or edited message said';
const RETENTION = 'MESSAGE_LOG_RETENTION_DAYS from posting, at most 30 days';

const field = (table: string, column: string): DataField => ({
  table,
  column,
  onErase: 'delete',
  purpose: PURPOSE,
  retention: RETENTION,
});

export const messageLogData: ModuleData = {
  fields: [
    field('message_log_message', 'author_id'),
    field('message_log_message', 'content'),
    field('message_log_version', 'content'),
  ],
  export: ({ db }, person) => exportMessageLog(db, person),
  erase: (_context, person, _at, tx) => eraseFromMessageLog(tx, person),
  purge: async (_context, now, tx) => ({ deleted: await purgeMessageLog(tx, now), anonymized: 0 }),
  expire: async (_context, now, tx) => ({ deleted: await expireMessageLog(tx, now), anonymized: 0 }),
  eraseGuild: (_context, guildId, tx) => eraseServerMessageLog(tx, guildId),
};
