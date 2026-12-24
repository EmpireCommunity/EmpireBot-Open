import type { ServerView } from '@empirecommunity/bot-contracts';
import {
  channelPermissions,
  DANGEROUS_PERMISSIONS,
  effectivePermissions,
  VIEW_AND_SPEAK_PERMISSIONS,
} from '@empirecommunity/bot-core';

/** Who may read what of the log (docs/contracts/messages.md, "Reading"), over what was just read from Discord. */

/** Voice and stage channels: their text chat takes Connect too. */
const VOICE: ReadonlySet<number> = new Set([2, 13]);

export interface Reader {
  readonly guildId: string;
  readonly userId: string;
  /** Without @everyone. */
  readonly roleIds: readonly string[];
}

export interface Access {
  /** The owner or an Administrator: reads also what is gone. */
  readonly everything: boolean;
  /** Whether the reader may read a channel, or the channel a thread belongs to. */
  may(channelId: string): boolean;
}

export function accessOf(view: ServerView, { guildId, userId, roleIds }: Reader): Access {
  const roles = new Map(view.roles.map((role) => [role.roleId, { ...role, position: 0, managed: false }]));
  const permissions = effectivePermissions(roles, guildId, roleIds);
  const everything = userId === view.ownerId || (permissions & DANGEROUS_PERMISSIONS.Administrator) !== 0n;
  const channels = new Map(view.channels.map((channel) => [channel.channelId, channel]));
  const { ViewChannel, ReadMessageHistory, Connect } = VIEW_AND_SPEAK_PERMISSIONS;
  return {
    everything,
    may(channelId) {
      if (everything) return true;
      const channel = channels.get(channelId);
      // Deleted, or hidden from the bot: gone.
      if (!channel) return false;
      const need = ViewChannel | ReadMessageHistory | (VOICE.has(channel.type) ? Connect : 0n);
      const holder = { guildId, userId, roleIds, permissions };
      return (channelPermissions(holder, channel.overwrites) & need) === need;
    },
  };
}

/** Whether members without any role see the channel. One that is not in the list is taken as not. */
export function everyoneSees(view: ServerView, guildId: string, channelId: string): boolean {
  const channel = view.channels.find((one) => one.channelId === channelId);
  const everyone = view.roles.find((role) => role.roleId === guildId);
  if (!channel || !everyone) return false;
  const holder = { guildId, userId: '0', roleIds: [], permissions: BigInt(everyone.permissions) };
  return (channelPermissions(holder, channel.overwrites) & VIEW_AND_SPEAK_PERMISSIONS.ViewChannel) !== 0n;
}

export interface Skipped {
  readonly ignoredChannelIds: readonly string[];
  readonly noticeChannelId: string | null;
}

/** Whether the log no longer covers a place: ignored since, as the purge will find it. */
export function isSkipped(
  view: ServerView,
  { ignoredChannelIds, noticeChannelId }: Skipped,
  channelId: string,
  parentChannelId: string | null,
): boolean {
  const category = view.channels.find((one) => one.channelId === (parentChannelId ?? channelId))?.categoryId;
  const places = [channelId, parentChannelId, category];
  return places.some((place) => place != null && (place === noticeChannelId || ignoredChannelIds.includes(place)));
}
