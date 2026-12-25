import type { CooldownFacts } from '@empirecommunity/bot-contracts';
import { loadCooldownFacts, type Pool } from '@empirecommunity/bot-db';

import { acceptsNoCommandRule } from '../authorization/exemptions.js';

/** Cooldowns per server, member and command, kept in memory (docs/contracts/permissions.md, "Cooldown"). */

const SWEEP_EVERY_MS = 60_000;

export interface CooldownQuery {
  readonly guildId: string;
  readonly userId: string;
  readonly command: string;
  /** What the manifest declares. */
  readonly seconds: number;
  readonly channelId: string | null;
  /** Only for a thread; null when its parent is not known. */
  readonly threadParentId?: string | null;
  readonly actorRoleIds: readonly string[];
  /** No override applies and nothing is read: the seconds are those given. */
  readonly fixed?: boolean;
}

export type CooldownResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

/** The smallest override among the roles; else that of the thread, its parent or the category; else the manifest's. */
export function cooldownSeconds(query: CooldownQuery, { overrides, categoryId }: CooldownFacts): number {
  const held = new Set([query.guildId, ...query.actorRoleIds]);
  const ofRoles = overrides.filter((o) => o.subjectType === 'role' && held.has(o.subjectId));
  if (ofRoles.length > 0) return Math.min(...ofRoles.map(({ seconds }) => seconds));
  for (const channelId of [query.channelId, query.threadParentId, categoryId]) {
    const found = overrides.find((o) => o.subjectType === 'channel' && o.subjectId === channelId);
    if (found) return found.seconds;
  }
  return query.seconds;
}

export function createCooldownService(deps: { readonly pool: Pick<Pool, 'query'>; readonly now?: () => number }): {
  check(query: CooldownQuery): Promise<CooldownResult>;
} {
  const { pool, now = Date.now } = deps;
  // When each running cooldown ends. A restart forgets them.
  const running = new Map<string, number>();
  let nextSweep = 0;

  const sweep = (time: number) => {
    if (time < nextSweep) return;
    nextSweep = time + SWEEP_EVERY_MS;
    for (const [key, until] of running) if (until <= time) running.delete(key);
  };

  const secondsFor = async (query: CooldownQuery) => {
    if (query.fixed || acceptsNoCommandRule(query.command)) return query.seconds;
    // Of a thread, the category is its parent's.
    const placed = query.threadParentId === undefined ? query.channelId : query.threadParentId;
    return cooldownSeconds(query, await loadCooldownFacts(pool, query.guildId, query.command, placed));
  };

  return {
    async check(query) {
      const seconds = await secondsFor(query);
      if (seconds === 0) return { allowed: true };
      // Nothing is awaited from here on, so two uses at once cannot both pass.
      const key = `${query.guildId}:${query.userId}:${query.command}`;
      const time = now();
      sweep(time);
      const until = running.get(key) ?? 0;
      if (until > time) return { allowed: false, retryAfterSeconds: (until - time) / 1000 };
      running.set(key, time + seconds * 1000);
      return { allowed: true };
    },
  };
}
