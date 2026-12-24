import {
  auditReason,
  type CallOptions,
  type ChannelOverwrite,
  type Person,
  type RolePort,
} from '@empirecommunity/bot-contracts';
import { type REST, Routes } from 'discord.js';

import { call } from './moderation-port.js';

/**
 * One role added or removed, and the channels with their overwrites. docs.discord.com/developers/resources/guild
 * (add-guild-member-role, remove-guild-member-role, get-guild-channels), checked 2026-12-24.
 */

export interface OverwritePayload {
  readonly id: string;
  readonly type: number;
  readonly allow: string;
  readonly deny: string;
}

interface ChannelPayload {
  readonly id: string;
  readonly permission_overwrites?: readonly OverwritePayload[];
}

/** As the permission computation takes them: Discord writes 0 for a role and 1 for a member. */
export const overwritesOf = (payload: readonly OverwritePayload[] = []): ChannelOverwrite[] =>
  payload.map(({ id, type, allow, deny }) => ({ id, type: type === 0 ? 'role' : 'member', allow, deny }));

// The library waits out a rate limit before it looks at the signal: the answer here ends with it.
export async function until<Answer>(signal: AbortSignal, work: Promise<Answer>): Promise<Answer> {
  let stop: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** `restOf` throws while the bot is not connected, or is not in that server. */
export function createRolePort(restOf: (guildId: string) => REST): RolePort {
  const change = async (
    method: 'put' | 'delete',
    { guildId, userId }: Person,
    roleId: string,
    { reason, signal }: CallOptions,
  ) => {
    const rest = restOf(guildId);
    const route = Routes.guildMemberRole(guildId, userId, roleId);
    return call(() => rest[method](route, { reason: auditReason(reason), signal }), signal);
  };

  return {
    async channels(guildId, signal) {
      const found = await until(signal, restOf(guildId).get(Routes.guildChannels(guildId), { signal }));
      return (found as readonly ChannelPayload[]).map(({ id, permission_overwrites: overwrites }) => ({
        channelId: id,
        overwrites: overwritesOf(overwrites),
      }));
    },
    addRole: (person, roleId, options) => change('put', person, roleId, options),
    removeRole: (person, roleId, options) => change('delete', person, roleId, options),
  };
}
