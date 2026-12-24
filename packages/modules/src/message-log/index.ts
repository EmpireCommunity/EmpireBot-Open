import type { ModuleManifest } from '@empirecommunity/bot-contracts';

import { messageLogData } from './data.js';

/**
 * The message log (docs/contracts/messages.md). Only what it holds about people is installed until its commands exist:
 * with no command, setting or message handler installed, no server can turn it on and nothing is recorded.
 */
export const messageLogDataManifest = { id: 'message-log', data: messageLogData } satisfies ModuleManifest;
