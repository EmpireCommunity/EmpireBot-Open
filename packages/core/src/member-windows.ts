/**
 * What a rule counts per member, in memory and bounded (docs/contracts/messages.md, "Under a flood"). One server takes
 * only its share, so that a large one does not empty the others; the least recently seen member is forgotten and starts
 * from zero. Nothing is kept longer than the window of the rule.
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
  stop(): void;
}

/** `keepMs`: the window of the rule. */
export function createMemberWindows<T>(
  keepMs: number,
  limits: MemberWindowLimits = MEMBER_WINDOW_LIMITS,
  now: () => number = Date.now,
): MemberWindows<T> {
  // Both keep the least recently seen first.
  const members = new Map<string, { readonly guildId: string; readonly entries: { at: number; entry: T }[] }>();
  const servers = new Map<string, Set<string>>();

  const forget = (key: string) => {
    const guildId = members.get(key)?.guildId ?? '';
    members.delete(key);
    const server = servers.get(guildId);
    server?.delete(key);
    if (server?.size === 0) servers.delete(guildId);
  };

  // The idle are the first: whoever has nothing within the window is forgotten, also in a silent server.
  const sweep = () => {
    const since = now() - keepMs;
    for (const [key, { entries }] of members) {
      if ((entries.at(-1)?.at ?? since) > since) break;
      forget(key);
    }
  };
  const timer = setInterval(sweep, keepMs).unref();

  const makeRoom = (guildId: string) => {
    const server = servers.get(guildId);
    const full = server !== undefined && server.size >= limits.membersPerServer;
    if (!full && members.size < limits.members) return;
    const [oldest] = full ? server : members.keys();
    if (oldest !== undefined) forget(oldest);
  };

  return {
    add(guildId, userId, entry) {
      sweep();
      const at = now();
      const key = `${guildId}:${userId}`;
      let member = members.get(key);
      if (member) forget(key);
      else makeRoom(guildId);
      member ??= { guildId, entries: [] };
      members.set(key, member);
      const server = servers.get(guildId) ?? new Set<string>();
      servers.set(guildId, server.add(key));
      member.entries.push({ at, entry });
      const since = at - keepMs;
      while (member.entries.length > limits.entriesPerMember || (member.entries[0]?.at ?? at) <= since) {
        member.entries.shift();
      }
      return member.entries.map((one) => one.entry);
    },
    stop: () => clearInterval(timer),
  };
}
