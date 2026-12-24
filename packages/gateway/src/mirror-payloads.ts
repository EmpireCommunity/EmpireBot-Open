import type {
  MirrorChannel,
  MirrorMember,
  MirrorRole,
} from "@empirecommunity/bot-contracts";
import { z } from "zod";

/**
 * The gateway payloads the mirror reads, as they arrive on the wire: the library caches only part of them and its
 * events skip what it has not cached. Shapes: docs.discord.com/developers/events/gateway-events.
 */

// docs.discord.com/developers/resources/channel#channel-object-obfuscated-channels: only this flag says that the bot
// cannot see the channel; its name and overwrites are then placeholders.
const CHANNEL_OBFUSCATED = 1 << 17;
const ROLE_OVERWRITE = 0;

const id = z.string().regex(/^[0-9]{1,20}$/);
const bits = z.string().regex(/^[0-9]{1,39}$/);
const time = z.string().max(40).nullish();

const role = z
  .object({
    id,
    name: z.string(),
    position: z.int(),
    permissions: bits,
    managed: z.boolean(),
  })
  .transform(({ id: roleId, ...rest }): MirrorRole => ({ roleId, ...rest }));

const channel = z
  .object({
    id,
    type: z.int(),
    position: z.int().optional(),
    parent_id: id.nullish(),
    name: z.string().nullish(),
    flags: z.int().optional(),
    permission_overwrites: z
      .array(z.object({ id, type: z.int(), allow: bits, deny: bits }))
      .optional(),
  })
  .transform((data): MirrorChannel => {
    const hidden = ((data.flags ?? 0) & CHANNEL_OBFUSCATED) !== 0;
    const overwrites = hidden ? [] : (data.permission_overwrites ?? []);
    return {
      channelId: data.id,
      parentId: data.parent_id ?? null,
      type: data.type,
      position: data.position ?? 0,
      name: hidden ? null : (data.name ?? ""),
      overwrites: overwrites
        .filter(({ type }) => type === ROLE_OVERWRITE)
        .map(({ id: roleId, allow, deny }) => ({ roleId, allow, deny })),
    };
  });

const member = z
  .object({
    user: z.object({ id, bot: z.boolean().optional() }),
    roles: z.array(id),
    joined_at: time,
    pending: z.boolean().optional(),
  })
  .transform(({ user, roles, joined_at: joinedAt, pending }): MirrorMember => ({
    userId: user.id,
    joinedAt: joinedAt ?? null,
    roleIds: roles,
    ...(pending !== undefined && { pending }),
    ...(user.bot && { bot: true }),
  }));

export const payloads = {
  ready: z.object({
    guilds: z.array(z.object({ id })),
    shard: z.tuple([z.int(), z.int().min(1)]).optional(),
  }),
  // Every server has at least @everyone: a list without roles is not a server's.
  guild: z.object({
    id,
    name: z.string(),
    owner_id: id,
    joined_at: time,
    roles: z.array(role).min(1),
    channels: z.array(channel),
  }),
  guildUpdate: z.object({ id, name: z.string(), owner_id: id }),
  guildDelete: z.object({ id, unavailable: z.boolean().optional() }),
  role: z.object({ guild_id: id, role }),
  roleDelete: z.object({ guild_id: id, role_id: id }),
  channel: z.object({ guild_id: id }),
  channelBody: channel,
  member: z.object({ guild_id: id }),
  memberBody: member,
  // A username is at most 32 characters: docs.discord.com/developers/resources/user
  memberRemove: z.object({
    guild_id: id,
    user: z.object({
      id,
      username: z.string().max(100).optional(),
      bot: z.boolean().optional(),
    }),
  }),
  membersChunk: z.object({
    guild_id: id,
    members: z.array(member),
    chunk_index: z.int().min(0),
    chunk_count: z.int().min(1),
    nonce: z.string().optional(),
  }),
  rateLimited: z.object({
    opcode: z.int(),
    retry_after: z.number().min(0),
    meta: z.object({ guild_id: id, nonce: z.string().optional() }),
  }),
};
