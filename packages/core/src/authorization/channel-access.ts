import type { ChannelOverwrite, ChannelOverwrites } from '@empirecommunity/bot-contracts';

import { ALL_PERMISSIONS, DANGEROUS_PERMISSIONS, VIEW_AND_SPEAK_PERMISSIONS } from './permissions.js';

export interface Holder {
  readonly guildId: string;
  readonly userId: string;
  /** Without @everyone. */
  readonly roleIds: readonly string[];
  /** Server-wide permissions. */
  readonly permissions: bigint;
}

const over = (bits: bigint, overwrites: readonly ChannelOverwrite[]) => {
  const all = (of: 'allow' | 'deny') => overwrites.reduce((sum, one) => sum | BigInt(one[of]), 0n);
  return (bits & ~all('deny')) | all('allow');
};

/** docs.discord.com/developers/topics/permissions#permission-overwrites */
export function channelPermissions(holder: Holder, overwrites: readonly ChannelOverwrite[]): bigint {
  const { guildId, userId, roleIds, permissions } = holder;
  if ((permissions & DANGEROUS_PERMISSIONS.Administrator) !== 0n) return ALL_PERMISSIONS;
  const of = (type: ChannelOverwrite['type'], ids: readonly string[]) =>
    overwrites.filter((one) => one.type === type && ids.includes(one.id));
  const bits = over(over(over(permissions, of('role', [guildId])), of('role', roleIds)), of('member', [userId]));
  // Without seeing a channel nothing can be done in it.
  return (bits & VIEW_AND_SPEAK_PERMISSIONS.ViewChannel) === 0n ? 0n : bits;
}

/** Whether some channel gives the role what the holder does not have there. */
export function opensMoreThan(holder: Holder, roleId: string, channels: readonly ChannelOverwrites[]): boolean {
  return channels.some(({ overwrites }) => {
    const given = overwrites.find((one) => one.type === 'role' && one.id === roleId);
    const allow = BigInt(given?.allow ?? '0');
    return allow !== 0n && (allow & ~channelPermissions(holder, overwrites)) !== 0n;
  });
}
