import type { LogViewPort } from '@empirecommunity/bot-contracts';
import { type REST, Routes } from 'discord.js';

import { until } from './role-port.js';

/**
 * The server as Discord holds it now. docs.discord.com/developers/resources/guild (get-guild, get-guild-channels) and
 * resources/channel (get-channel), checked 2026-12-24: the channels the bot cannot view are left out of the list.
 */

interface GuildPayload {
  readonly owner_id: string;
  readonly roles: readonly { readonly id: string; readonly permissions: string }[];
}

interface ChannelPayload {
  readonly id: string;
  readonly type: number;
  readonly parent_id?: string | null;
  readonly permission_overwrites?: readonly {
    readonly id: string;
    readonly type: number;
    readonly allow: string;
    readonly deny: string;
  }[];
}

/** Unknown channel, missing access and missing permissions: there is nothing the bot can show of it. */
const GONE: ReadonlySet<unknown> = new Set([10003, 50001, 50013]);

/** `restOf` throws while the bot is not connected, or is not in that server. */
export function createViewPort(restOf: (guildId: string) => REST): LogViewPort {
  return {
    async view(guildId, signal) {
      const rest = restOf(guildId);
      const [guild, channels] = await until(
        signal,
        Promise.all([
          rest.get(Routes.guild(guildId), { signal }),
          rest.get(Routes.guildChannels(guildId), { signal }),
        ]),
      );
      const { owner_id: ownerId, roles } = guild as GuildPayload;
      return {
        ownerId,
        roles: roles.map(({ id, permissions }) => ({ roleId: id, permissions })),
        channels: (channels as readonly ChannelPayload[]).map(
          ({ id, type, parent_id: categoryId = null, permission_overwrites: overwrites = [] }) => ({
            channelId: id,
            type,
            categoryId,
            overwrites: overwrites.map(({ id: subject, type: kind, allow, deny }) => ({
              id: subject,
              type: kind === 0 ? 'role' : 'member',
              allow,
              deny,
            })),
          }),
        ),
      };
    },
    async threadExists(guildId, threadId, signal) {
      try {
        const found = await until(signal, restOf(guildId).get(Routes.channel(threadId), { signal }));
        return (found as { guild_id?: string }).guild_id === guildId;
      } catch (error) {
        if (GONE.has((error as { code?: unknown }).code)) return false;
        throw error;
      }
    },
  };
}
