import type { IntentName, ModuleManifest } from '@empirecommunity/bot-contracts';
import { GatewayIntentBits } from 'discord.js';

const BITS = {
  Guilds: GatewayIntentBits.Guilds,
  GuildMembers: GatewayIntentBits.GuildMembers,
  GuildModeration: GatewayIntentBits.GuildModeration,
  GuildExpressions: GatewayIntentBits.GuildExpressions,
  GuildIntegrations: GatewayIntentBits.GuildIntegrations,
  GuildWebhooks: GatewayIntentBits.GuildWebhooks,
  GuildInvites: GatewayIntentBits.GuildInvites,
  GuildVoiceStates: GatewayIntentBits.GuildVoiceStates,
  GuildMessages: GatewayIntentBits.GuildMessages,
  GuildMessageReactions: GatewayIntentBits.GuildMessageReactions,
  GuildMessageTyping: GatewayIntentBits.GuildMessageTyping,
  DirectMessages: GatewayIntentBits.DirectMessages,
  DirectMessageReactions: GatewayIntentBits.DirectMessageReactions,
  DirectMessageTyping: GatewayIntentBits.DirectMessageTyping,
  MessageContent: GatewayIntentBits.MessageContent,
  GuildScheduledEvents: GatewayIntentBits.GuildScheduledEvents,
  AutoModerationConfiguration: GatewayIntentBits.AutoModerationConfiguration,
  AutoModerationExecution: GatewayIntentBits.AutoModerationExecution,
  GuildMessagePolls: GatewayIntentBits.GuildMessagePolls,
  DirectMessagePolls: GatewayIntentBits.DirectMessagePolls,
} as const satisfies Record<IntentName, GatewayIntentBits>;

/**
 * The union of what the installed manifests declare, the core's included, and nothing else. Fixed at Identify, so a
 * per-server switch never changes it (docs/contracts/module.md). MessageContent also needs the host's word
 * (docs/contracts/messages.md, "Intents and permissions").
 */
export function intentsOf(manifests: readonly ModuleManifest[], messageContent = false): GatewayIntentBits[] {
  const names = new Set(manifests.flatMap((manifest) => manifest.intents ?? []));
  if (!messageContent) names.delete('MessageContent');
  return [...names].map((name) => BITS[name]);
}
