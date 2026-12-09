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

/**
 * What channel rules need of a thread: absent for any other channel, and null when the parent is not known. The library
 * hands over the channel only when it has it cached: without it the request counts as a thread with an unknown parent,
 * so that a rule is never skipped.
 */
export function threadParentOf(channel: { isThread(): boolean; parentId?: string | null } | null): {
  threadParentId?: string | null;
} {
  if (channel === null) return { threadParentId: null };
  return channel.isThread() ? { threadParentId: channel.parentId ?? null } : {};
}
