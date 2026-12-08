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
