/**
 * The gateway intents a module may declare (docs/contracts/module.md). A closed list of the names Discord uses; the
 * gateway maps them to bits. GuildPresences is not on it: it is never requested.
 */
export const INTENT_NAMES = [
  'Guilds',
  'GuildMembers',
  'GuildModeration',
  'GuildExpressions',
  'GuildIntegrations',
  'GuildWebhooks',
  'GuildInvites',
  'GuildVoiceStates',
  'GuildMessages',
  'GuildMessageReactions',
  'GuildMessageTyping',
  'DirectMessages',
  'DirectMessageReactions',
  'DirectMessageTyping',
  'MessageContent',
  'GuildScheduledEvents',
  'AutoModerationConfiguration',
  'AutoModerationExecution',
  'GuildMessagePolls',
  'DirectMessagePolls',
] as const;

export type IntentName = (typeof INTENT_NAMES)[number];
