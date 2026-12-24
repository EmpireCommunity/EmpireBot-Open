import {
  auditReason,
  BAN_PAGE_SIZE,
  type CallOptions,
  type CallResult,
  type MessageSpec,
  type ModerationPort,
  type Person,
} from '@empirecommunity/bot-contracts';
import type { Translator } from '@empirecommunity/bot-i18n';
import { DiscordAPIError, type Guild, MessageFlags, PermissionFlagsBits, type REST, Routes } from 'discord.js';

import type { GatewayPorts } from './ports.js';
import { createRenderer } from './render.js';

/**
 * What the moderation service asks of Discord. docs.discord.com/developers/resources/guild (create-guild-ban,
 * remove-guild-ban, get-guild-ban, remove-guild-member, modify-guild-member, get-guild-member), checked 2026-12-24.
 */

/** What the bot knows of a server it is in. */
export interface GuildView {
  readonly name: string;
  readonly preferredLocale: string;
  readonly ownerId: string;
  readonly roles: ReadonlyMap<string, { readonly position: number; readonly permissions: bigint }>;
  /** @everyone included. */
  readonly botRoleIds: readonly string[];
}

export interface ModerationPortOptions {
  /** Throws while the bot is not connected, or is not in that server. */
  readonly connection: (guildId: string) => { readonly rest: REST; readonly guild: GuildView };
  readonly translator: Translator;
  readonly resolveLocale: GatewayPorts['resolveLocale'];
}

export function guildViewOf(guild: Guild): GuildView {
  const { me } = guild.members;
  if (!me) throw new Error('the bot does not know its own member yet');
  return {
    name: guild.name,
    preferredLocale: guild.preferredLocale,
    ownerId: guild.ownerId,
    roles: new Map(
      guild.roles.cache.map(
        (role) => [role.id, { position: role.position, permissions: role.permissions.bitfield }] as const,
      ),
    ),
    botRoleIds: [...me.roles.cache.keys()],
  };
}

// Unknown member, unknown user, unknown ban: the 404s that are a definite answer about the person.
const UNKNOWN_MEMBER = new Set<number | string>([10007, 10013]);
const UNKNOWN_BAN = new Set<number | string>([10026, 10013]);
const UNKNOWN_TARGET = new Set<number | string>([10007, 10013, 10026]);

const isUnknown = (error: unknown, codes: ReadonlySet<number | string>) =>
  error instanceof DiscordAPIError && error.status === 404 && codes.has(error.code);

async function read<Answer>(work: Promise<unknown>, codes: ReadonlySet<number | string>): Promise<Answer | null> {
  try {
    return (await work) as Answer;
  } catch (error) {
    if (isUnknown(error, codes)) return null;
    throw error;
  }
}

function resultOf(error: unknown): CallResult {
  if (isUnknown(error, UNKNOWN_TARGET)) return 'not_found';
  if (!(error instanceof DiscordAPIError)) return 'unknown';
  return error.status >= 400 && error.status < 500 && error.status !== 429 ? 'refused' : 'unknown';
}

/**
 * The library checks the signal before it sends, so an aborted call is never sent. Its waits for a rate limit do not
 * end with the signal: the answer here does.
 */
export async function call(send: () => Promise<unknown>, signal: AbortSignal): Promise<CallResult> {
  if (signal.aborted) return 'unknown';
  let stop: () => void = () => undefined;
  const aborted = new Promise<CallResult>((resolve) => {
    stop = () => resolve('unknown');
    signal.addEventListener('abort', stop, { once: true });
  });
  const sent = send().then((): CallResult => 'done', resultOf);
  try {
    return await Promise.race([sent, aborted]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function mayActOn(guild: GuildView, userId: string, roleIds: readonly string[], action: 'ban' | 'kick' | 'mute') {
  const highest = (ids: readonly string[]) => Math.max(0, ...ids.map((id) => guild.roles.get(id)?.position ?? 0));
  if (userId === guild.ownerId || highest(roleIds) >= highest(guild.botRoleIds)) return false;
  // Discord refuses to time out an administrator.
  return action !== 'mute' || (permissionsOf(guild, roleIds) & PermissionFlagsBits.Administrator) === 0n;
}

const permissionsOf = (guild: GuildView, roleIds: readonly string[]) =>
  roleIds.reduce((bits, id) => bits | (guild.roles.get(id)?.permissions ?? 0n), 0n);

const NEEDED = {
  ban: PermissionFlagsBits.BanMembers,
  kick: PermissionFlagsBits.KickMembers,
  mute: PermissionFlagsBits.ModerateMembers,
} as const;

const holds = (guild: GuildView, action: keyof typeof NEEDED) =>
  (permissionsOf(guild, guild.botRoleIds) & (PermissionFlagsBits.Administrator | NEEDED[action])) !== 0n;

interface MemberPayload {
  readonly roles: readonly string[];
  readonly communication_disabled_until?: string | null;
}

export function createModerationPort({ connection, translator, resolveLocale }: ModerationPortOptions): ModerationPort {
  const renderer = createRenderer(translator, 'moderation', () => undefined);
  const memberOf = ({ guildId, userId }: Person) =>
    read<MemberPayload>(connection(guildId).rest.get(Routes.guildMember(guildId, userId)), UNKNOWN_MEMBER);

  const act = async (
    { guildId }: Person,
    { reason, signal }: CallOptions,
    send: (rest: REST, options: { reason: string; signal: AbortSignal }) => Promise<unknown>,
  ) => {
    // Rejects, and never throws at the caller, while there is no connection.
    const { rest } = connection(guildId);
    return call(() => send(rest, { reason: auditReason(reason), signal }), signal);
  };

  // The server's name goes into the message and into each of its lines.
  const named = ({ params, lines, ...spec }: MessageSpec, server: string): MessageSpec => ({
    ...spec,
    params: { ...params, server },
    ...(lines && { lines: lines.map((line) => ({ ...line, params: { ...line.params, server } })) }),
  });

  return {
    async member(person) {
      const found = await memberOf(person);
      if (!found) return null;
      const until = found.communication_disabled_until;
      return { timeoutUntil: until ? new Date(until) : null };
    },

    async ban({ guildId, userId }, signal) {
      const found = await read<{ reason?: string | null }>(
        connection(guildId).rest.get(Routes.guildBan(guildId, userId), { signal }),
        UNKNOWN_BAN,
      );
      return found && { reason: found.reason ?? null };
    },

    async bans(guildId, after) {
      const query = new URLSearchParams({ limit: String(BAN_PAGE_SIZE), after });
      const page = await connection(guildId).rest.get(Routes.guildBans(guildId), { query });
      return (page as { user: { id: string } }[]).map(({ user }) => user.id);
    },

    mayUnban: async (guildId) => holds(connection(guildId).guild, 'ban'),

    async mayAct(person, action) {
      const { guild } = connection(person.guildId);
      if (!holds(guild, action)) return false;
      const found = await memberOf(person);
      return !found || mayActOn(guild, person.userId, found.roles, action);
    },

    addBan: (person, { deleteMessageSeconds, ...options }) =>
      act(person, options, (rest, sent) =>
        rest.put(Routes.guildBan(person.guildId, person.userId), {
          ...sent,
          body: { delete_message_seconds: deleteMessageSeconds },
        }),
      ),

    removeBan: (person, options) =>
      act(person, options, (rest, sent) => rest.delete(Routes.guildBan(person.guildId, person.userId), sent)),

    kick: (person, options) =>
      act(person, options, (rest, sent) => rest.delete(Routes.guildMember(person.guildId, person.userId), sent)),

    setTimeout: (person, until, options) =>
      act(person, options, (rest, sent) =>
        rest.patch(Routes.guildMember(person.guildId, person.userId), {
          ...sent,
          body: { communication_disabled_until: until?.toISOString() ?? null },
        }),
      ),

    async directMessage({ guildId, userId }, message, signal) {
      try {
        const { rest, guild } = connection(guildId);
        const query = { guildId, userId, userLocale: '', guildLocale: guild.preferredLocale };
        const { member, gender } = await resolveLocale(query);
        const { content } = renderer.message(named(message, guild.name), { locale: member, gender });
        const channel = await rest.post(Routes.userChannels(), { body: { recipient_id: userId }, signal });
        const body = { content, allowed_mentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
        await rest.post(Routes.channelMessages((channel as { id: string }).id), { body, signal });
        return true;
      } catch {
        return false;
      }
    },
  };
}
