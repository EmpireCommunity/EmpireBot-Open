/**
 * Every role id a member of an interaction holds, @everyone included. discord.js hands over either the raw payload,
 * with `roles` as ids, or a GuildMember, whose role cache silently leaves out roles it has not seen: the ids are then
 * read from the member itself. A test with such a role pins this to the installed version.
 */
export function roleIdsOf(member: unknown, guildId: string): readonly string[] | null {
  if (typeof member !== 'object' || member === null) return null;
  const { _roles: held, roles } = member as { _roles?: unknown; roles?: unknown };
  const ids = Array.isArray(held) ? held : roles;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return null;
  return [...new Set([guildId, ...(ids as string[])])];
}
