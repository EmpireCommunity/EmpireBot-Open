import { createMessageLogService, type MessageLogOptions } from '@empirecommunity/bot-domain';
import type { BotApp } from '@empirecommunity/bot-gateway';

const NOTICE_LIMIT_MS = 10_000;

/**
 * The message log over an application that is built after it: what asks Discord asks for the application at each call,
 * and fails while there is none.
 */
export function composeMessageLog(
  options: Omit<MessageLogOptions, 'view' | 'post'>,
  resolve: () => BotApp | undefined,
) {
  const app = () => {
    const found = resolve();
    if (!found) throw new Error('the bot has not started');
    return found;
  };
  return createMessageLogService({
    ...options,
    view: {
      view: async (guildId, signal) => app().view.view(guildId, signal),
      threadExists: async (guildId, threadId, signal) => app().view.threadExists(guildId, threadId, signal),
    },
    post: async (guildId, channelId, lines) =>
      app().sendAlert(guildId, { channelId }, lines, AbortSignal.timeout(NOTICE_LIMIT_MS)),
  });
}
