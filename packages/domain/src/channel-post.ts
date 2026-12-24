import type { RolePort } from '@empirecommunity/bot-contracts';
import {
  channelPermissions,
  effectivePermissions,
  type Staff,
  VIEW_AND_SPEAK_PERMISSIONS,
} from '@empirecommunity/bot-core';
import type { ServerRoles } from '@empirecommunity/bot-db';

/**
 * Who may choose a channel for the bot to post in (docs/contracts/joining-roles.md, "Welcome text"): the staff member
 * and the bot must both see it and write in it, as Discord has it now.
 */

const { ViewChannel, SendMessages } = VIEW_AND_SPEAK_PERMISSIONS;

export type Channels = Awaited<ReturnType<RolePort['channels']>>;

export const factsOf = (server: ServerRoles) => new Map(server.roles.map((role) => [role.roleId, role]));

/** What someone holding these roles can do in one channel. */
export function inChannel(
  server: ServerRoles,
  guildId: string,
  userId: string,
  roleIds: readonly string[],
  channel: Channels[number],
): bigint {
  const permissions = effectivePermissions(factsOf(server), guildId, roleIds);
  return channelPermissions({ guildId, userId, roleIds, permissions }, channel.overwrites);
}

export const speaks = (bits: bigint) => (bits & ViewChannel) !== 0n && (bits & SendMessages) !== 0n;

/**
 * Who is refused: the bot, the staff member, or neither. `found` is null when the server cannot be read, and `channels`
 * reads those the bot can view.
 */
export async function refusedToPost(
  found: { readonly server: ServerRoles; readonly botId: string } | null,
  guildId: string,
  staff: Staff,
  channels: () => Promise<Channels>,
  channelId: string,
): Promise<'unavailable' | 'botChannel' | 'actorChannel' | null> {
  const { actor, interaction } = staff;
  if (!found || actor.kind !== 'member' || !interaction) return 'unavailable';
  const { server, botId } = found;
  const channel = (await channels()).find((one) => one.channelId === channelId);
  if (!channel || !speaks(inChannel(server, guildId, botId, server.botRoleIds, channel))) return 'botChannel';
  if (actor.userId === server.ownerId) return null;
  return speaks(inChannel(server, guildId, actor.userId, interaction.actorRoleIds, channel)) ? null : 'actorChannel';
}
