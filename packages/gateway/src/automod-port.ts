import { auditReason, type CallResult } from '@empirecommunity/bot-contracts';
import { DiscordAPIError, type Guild, PermissionFlagsBits, type REST, Routes } from 'discord.js';

import { call } from './moderation-port.js';

/**
 * What automod asks of Discord. docs.discord.com/developers/resources/message (delete-message, bulk-delete-messages),
 * checked 2026-12-24. Channels, the system and rules channels and the active threads come from the gateway cache, so a
 * raid on the bait channel costs no read.
 */

export interface AutomodPort {
  /** One request: the bulk delete for two to a hundred, which Discord takes only for messages of the last 14 days. */
  deleteMessages(
    guildId: string,
    channelId: string,
    messageIds: readonly string[],
    options: { readonly reason: string; readonly signal: AbortSignal },
  ): Promise<CallResult>;
  /** What a bait channel is judged by; null for a channel the server does not have. */
  channelFacts(
    guildId: string,
    channelId: string,
  ): Promise<{
    readonly type: number;
    readonly lastMessageId: string | null;
    readonly categoryId: string | null;
    readonly systemChannelId: string | null;
    readonly rulesChannelId: string | null;
    readonly hasThreads: boolean;
    readonly botMayAct: boolean;
  } | null>;
  /** The permissions of automod the bot does not hold in the server. */
  missingPermissions(guildId: string): readonly string[];
}

const NEEDED = ['ViewChannel', 'ManageMessages', 'ModerateMembers', 'BanMembers'] as const;
/** The message is gone already: what was asked has happened. */
const UNKNOWN_MESSAGE = 10_008;

export function createAutomodPort(connection: (guildId: string) => { readonly guild: Guild; readonly rest: REST }): AutomodPort {
  return {
    async deleteMessages(guildId, channelId, messageIds, { reason, signal }) {
      const { rest } = connection(guildId);
      const sent = { reason: auditReason(reason), signal };
      const [only] = messageIds;
      return call(async () => {
        try {
          if (messageIds.length === 1 && only) await rest.delete(Routes.channelMessage(channelId, only), sent);
          else await rest.post(Routes.channelBulkDelete(channelId), { ...sent, body: { messages: messageIds } });
        } catch (error) {
          if (!(error instanceof DiscordAPIError && error.code === UNKNOWN_MESSAGE)) throw error;
        }
      }, signal);
    },

    async channelFacts(guildId, channelId) {
      const { guild } = connection(guildId);
      const channel = guild.channels.cache.get(channelId);
      if (!channel || channel.isThread()) return null;
      const { me } = guild.members;
      return {
        botMayAct:
          me !== null &&
          channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageMessages]),
        type: channel.type,
        lastMessageId: 'lastMessageId' in channel ? channel.lastMessageId : null,
        categoryId: channel.parentId,
        systemChannelId: guild.systemChannelId,
        rulesChannelId: guild.rulesChannelId,
        hasThreads: guild.channels.cache.some(
          (other) => other.isThread() && other.parentId === channelId && !other.archived,
        ),
      };
    },

    missingPermissions(guildId) {
      const { me } = connection(guildId).guild.members;
      return me ? NEEDED.filter((name) => !me.permissions.has(PermissionFlagsBits[name])) : [...NEEDED];
    },
  };
}
