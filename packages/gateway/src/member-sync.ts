import { randomBytes } from 'node:crypto';

import type { MirrorMember } from '@empirecommunity/bot-contracts';

/**
 * Asks Discord for the complete member list of one server at a time (Request Guild Members). A list is handed over only
 * when every chunk of it arrived; what changed while it was arriving wins over what it says.
 */

/** Without a chunk for this long, the list is given up. */
export const CHUNK_TIMEOUT_MS = 30_000;
/** Discord accepts one request for all members per server in this window. */
export const REQUEST_INTERVAL_MS = 30_000;
/**
 * Between any two requests. A connection takes 120 sends a minute and the library holds the rest back, so that a
 * request held there would time out before it left.
 */
export const REQUEST_GAP_MS = 600;
const MAX_RETRY_MS = 10 * 60_000;

export interface MemberChunk {
  readonly guild_id: string;
  readonly members: readonly MirrorMember[];
  readonly chunk_index: number;
  readonly chunk_count: number;
  readonly nonce?: string | undefined;
}

export interface MemberSyncDependencies {
  request(guildId: string, nonce: string): void;
  complete(guildId: string, members: readonly MirrorMember[]): void;
  /** Nothing of the list is kept; it will be asked again. */
  failed(guildId: string, cause: 'timeout' | 'rate_limited' | 'not_sent' | 'empty'): void;
}

export interface MemberSync {
  schedule(guildId: string): void;
  /** The list handed over was written. Until then each one asked again waits longer. */
  saved(guildId: string): void;
  cancel(guildId: string): void;
  cancelAll(): void;
  chunk(chunk: MemberChunk): void;
  rateLimited(guildId: string, nonce: string | undefined, retryAfterSeconds: number): void;
  /** A member event: null when the member left. */
  change(guildId: string, userId: string, member: MirrorMember | null): void;
  stop(): void;
}

interface Collection {
  readonly guildId: string;
  readonly nonce: string;
  readonly members: Map<string, MirrorMember>;
  /** Members an event spoke of since the request. */
  readonly changed: Set<string>;
  readonly chunks: Set<number>;
  timer?: NodeJS.Timeout;
}

export function createMemberSync(deps: MemberSyncDependencies): MemberSync {
  const queue: string[] = [];
  const delayed = new Map<string, NodeJS.Timeout>();
  const requestedAt = new Map<string, number>();
  const failures = new Map<string, number>();
  const unsaved = new Map<string, number>();
  let gap: NodeJS.Timeout | undefined;
  let sentAt = -Infinity;
  let active: Collection | null = null;
  let stopped = false;

  const end = () => {
    clearTimeout(active?.timer);
    active = null;
  };

  const backoff = (count: number) => Math.min(REQUEST_INTERVAL_MS * 2 ** Math.max(count - 1, 0), MAX_RETRY_MS);

  const later = (guildId: string, wait: number) => {
    const timer = setTimeout(() => {
      delayed.delete(guildId);
      queue.push(guildId);
      pump();
    }, wait);
    timer.unref();
    delayed.set(guildId, timer);
  };

  const fail = (cause: Parameters<MemberSyncDependencies['failed']>[1], atLeast = 0) => {
    if (!active) return;
    const { guildId } = active;
    end();
    const count = (failures.get(guildId) ?? 0) + 1;
    failures.set(guildId, count);
    later(guildId, Math.max(atLeast, backoff(count)));
    deps.failed(guildId, cause);
    pump();
  };

  const arm = (collection: Collection) => {
    clearTimeout(collection.timer);
    collection.timer = setTimeout(() => fail('timeout'), CHUNK_TIMEOUT_MS);
    collection.timer.unref();
  };

  function pump(): void {
    if (active || stopped || gap || queue.length === 0) return;
    const wait = sentAt + REQUEST_GAP_MS - Date.now();
    if (wait > 0) {
      gap = setTimeout(() => {
        gap = undefined;
        pump();
      }, wait);
      gap.unref();
      return;
    }
    const guildId = queue.shift();
    if (guildId === undefined) return;
    sentAt = Date.now();
    const nonce = randomBytes(12).toString('hex');
    active = { guildId, nonce, members: new Map(), changed: new Set(), chunks: new Set() };
    arm(active);
    requestedAt.set(guildId, Date.now());
    try {
      deps.request(guildId, nonce);
    } catch {
      fail('not_sent');
    }
  }

  const cancel = (guildId: string) => {
    clearTimeout(delayed.get(guildId));
    delayed.delete(guildId);
    const queued = queue.indexOf(guildId);
    if (queued !== -1) queue.splice(queued, 1);
    if (active?.guildId === guildId) end();
  };

  const cancelAll = () => {
    for (const timer of delayed.values()) clearTimeout(timer);
    delayed.clear();
    queue.length = 0;
    clearTimeout(gap);
    gap = undefined;
    end();
  };

  return {
    schedule(guildId) {
      cancel(guildId);
      if (stopped) return;
      const wait = (requestedAt.get(guildId) ?? -Infinity) + backoff(unsaved.get(guildId) ?? 0) - Date.now();
      if (wait > 0) later(guildId, wait);
      else queue.push(guildId);
      pump();
    },
    saved(guildId) {
      unsaved.delete(guildId);
    },
    cancel(guildId) {
      cancel(guildId);
      pump();
    },
    cancelAll,
    chunk({ guild_id: guildId, members, chunk_index: index, chunk_count: count, nonce }) {
      if (!active || active.guildId !== guildId || active.nonce !== nonce || index >= count) return;
      active.chunks.add(index);
      for (const member of members) {
        if (!active.changed.has(member.userId)) active.members.set(member.userId, member);
      }
      if (active.chunks.size < count) return arm(active);
      const list = [...active.members.values()];
      // The bot itself is in every list.
      if (list.length === 0) return fail('empty');
      end();
      failures.delete(guildId);
      unsaved.set(guildId, (unsaved.get(guildId) ?? 0) + 1);
      deps.complete(guildId, list);
      pump();
    },
    rateLimited(guildId, nonce, retryAfterSeconds) {
      if (active?.guildId === guildId && active.nonce === nonce) fail('rate_limited', retryAfterSeconds * 1000);
    },
    change(guildId, userId, member) {
      if (active?.guildId !== guildId) return;
      active.changed.add(userId);
      if (member) active.members.set(userId, member);
      else active.members.delete(userId);
    },
    stop() {
      stopped = true;
      cancelAll();
    },
  };
}
