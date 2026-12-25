import { auditReason, type CallOptions, type Person, type RolePort } from '@empirecommunity/bot-contracts';
import { DiscordAPIError, type REST, RESTJSONErrorCodes, Routes } from 'discord.js';

import { call } from './moderation-port.js';

/**
 * One role added or removed, the channels with their overwrites and a member's timeout.
 * docs.discord.com/developers/resources/guild (add-guild-member-role, remove-guild-member-role, get-guild-channels,
 * get-guild-member), checked 2026-12-24.
 */

interface ChannelPayload {
  readonly id: string;
  readonly permission_overwrites?: readonly {
    readonly id: string;
    readonly type: number;
    readonly allow: string;
    readonly deny: string;
  }[];
}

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
      return (found as readonly ChannelPayload[]).map(({ id, permission_overwrites: overwrites = [] }) => ({
        channelId: id,
        overwrites: overwrites.map(({ id: subject, type, allow, deny }) => ({
          id: subject,
          type: type === 0 ? 'role' : 'member',
          allow,
          deny,
        })),
      }));
    },
    async member({ guildId, userId }, signal) {
      let found: unknown;
      try {
        found = await until(signal, restOf(guildId).get(Routes.guildMember(guildId, userId), { signal }));
      } catch (error) {
        // docs.discord.com/developers/topics/opcodes-and-status-codes: 10007 is Unknown Member.
        if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMember) return null;
        throw error;
      }
      const { roles, communication_disabled_until: timedOut } = found as {
        readonly roles?: readonly string[];
        readonly communication_disabled_until?: string | null;
      };
      return { roleIds: roles ?? [], timedOutUntil: timedOut ?? null };
    },
    addRole: (person, roleId, options) => change('put', person, roleId, options),
    removeRole: (person, roleId, options) => change('delete', person, roleId, options),
  };
}
