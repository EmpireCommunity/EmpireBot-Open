/**
 * What a rule counts per member, in memory and bounded (docs/contracts/messages.md, "Under a flood"). One server takes
 * only its share, so that a large one does not empty the others; the least recently seen member is forgotten and starts
 * from zero.
 */

export interface MemberWindowLimits {
  readonly entriesPerMember: number;
  readonly members: number;
  readonly membersPerServer: number;
}

export const MEMBER_WINDOW_LIMITS: MemberWindowLimits = {
  entriesPerMember: 30,
  members: 20_000,
  membersPerServer: 4_000,
};

export interface MemberWindows<T> {
  /** Adds an entry and returns what is kept of the member, the oldest first. */
  add(guildId: string, userId: string, entry: T): readonly T[];
}

export function createMemberWindows<T>(limits: MemberWindowLimits = MEMBER_WINDOW_LIMITS): MemberWindows<T> {
  // Both keep the least recently seen first.
  const members = new Map<string, { readonly guildId: string; readonly entries: T[] }>();
  const servers = new Map<string, Set<string>>();

  const forget = (key: string) => {
    const guildId = members.get(key)?.guildId ?? '';
    members.delete(key);
    const server = servers.get(guildId);
    server?.delete(key);
    if (server?.size === 0) servers.delete(guildId);
  };

  const makeRoom = (guildId: string) => {
    const server = servers.get(guildId);
    const full = server !== undefined && server.size >= limits.membersPerServer;
    if (!full && members.size < limits.members) return;
    const [oldest] = full ? server : members.keys();
    if (oldest !== undefined) forget(oldest);
  };

  return {
    add(guildId, userId, entry) {
      const key = `${guildId}:${userId}`;
      let member = members.get(key);
      if (member) forget(key);
      else makeRoom(guildId);
      member ??= { guildId, entries: [] };
      members.set(key, member);
      const server = servers.get(guildId) ?? new Set<string>();
      servers.set(guildId, server.add(key));
      member.entries.push(entry);
      if (member.entries.length > limits.entriesPerMember) member.entries.shift();
      return member.entries;
    },
  };
}
