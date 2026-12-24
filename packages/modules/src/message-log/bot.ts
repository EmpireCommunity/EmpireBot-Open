import type { BotPart } from '@empirecommunity/bot-contracts';
import { type Pool, writeMessageLog } from '@empirecommunity/bot-db';

/** The record stage of the message pipeline. Not installed yet: it goes in with the commands that read the log. */
export const messageLogBotPart = (pool: Pool): BotPart => ({
  moduleId: 'message-log',
  messages: { stage: 'record', record: (events) => writeMessageLog(pool, events) },
});
