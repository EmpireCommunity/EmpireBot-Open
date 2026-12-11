import { ChannelType } from 'discord.js';

/**
 * The role ids a member of an interaction holds, as Discord sends them: without @everyone. discord.js hands over either
 * the raw payload, with `roles` as ids, or a GuildMember, whose role cache silently leaves out roles it has not seen:
 * the ids are then read from the member itself. A test with such a role pins this to the installed version.
 * Null when there is no member to read.
 */
export function roleIdsOf(member: unknown): readonly string[] | null {
  if (typeof member !== 'object' || member === null) return null;
  const { _roles: held, roles } = member as { _roles?: unknown; roles?: unknown };
  const ids = Array.isArray(held) ? held : roles;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return null;
  return [...(ids as string[])];
}

/** The channel as an interaction payload carries it. */
export interface DeliveredChannel {
  readonly type: number;
  readonly parentId: string | null;
}

const THREADS: ReadonlySet<number> = new Set([
  ChannelType.AnnouncementThread,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
]);

/**
 * Reads the channel of a raw INTERACTION_CREATE: the library drops it unless it already holds the channel, and it does
 * not hold a private thread the bot is not in. Null when the payload says nothing usable.
 */
export function deliveredChannelOf(data: unknown): { id: string; channel: DeliveredChannel } | null {
  const { id, channel } = (data ?? {}) as { id?: unknown; channel?: { type?: unknown; parent_id?: unknown } };
  const { type, parent_id: parent } = channel ?? {};
  if (typeof id !== 'string' || typeof type !== 'number') return null;
  return { id, channel: { type, parentId: typeof parent === 'string' ? parent : null } };
}

/**
 * What channel rules need of a thread: absent for any other channel, and null when the parent is not known. The cached
 * channel counts first, then the one the payload carried. With neither, the request counts as a thread with an unknown
 * parent, so that a rule is never skipped.
 */
export function threadParentOf(
  cached: { isThread(): boolean; parentId?: string | null } | null,
  delivered?: DeliveredChannel,
): { threadParentId?: string | null } {
  if (cached) return cached.isThread() ? { threadParentId: cached.parentId ?? null } : {};
  if (!delivered) return { threadParentId: null };
  return THREADS.has(delivered.type) ? { threadParentId: delivered.parentId } : {};
}
