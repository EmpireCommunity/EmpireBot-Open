import type { ModerationPort } from '@empirecommunity/bot-contracts';

/**
 * The port of the application, which is built after the module that uses it: every call asks for it, and fails while
 * there is none.
 */
export function deferredModerationPort(resolve: () => ModerationPort | undefined): ModerationPort {
  const port = () => {
    const found = resolve();
    if (!found) throw new Error('the bot has not started');
    return found;
  };
  return {
    member: async (person) => port().member(person),
    ban: async (person, signal) => port().ban(person, signal),
    bans: async (guildId, after) => port().bans(guildId, after),
    mayUnban: async (guildId) => port().mayUnban(guildId),
    mayAct: async (person, action) => port().mayAct(person, action),
    addBan: async (person, options) => port().addBan(person, options),
    removeBan: async (person, options) => port().removeBan(person, options),
    kick: async (person, options) => port().kick(person, options),
    setTimeout: async (person, until, options) => port().setTimeout(person, until, options),
    directMessage: async (person, message, signal) => port().directMessage(person, message, signal),
  };
}
