import type { MemberArrival } from '@empirecommunity/bot-contracts';
import { type AlertService, type ConfigurationService, errorSummary, type Logger } from '@empirecommunity/bot-core';

import type { RoleService } from './service.js';

/**
 * Who joins gets the join roles, one member at a time per server (docs/contracts/joining-roles.md). The queues live in
 * memory: what is dropped or missed is not repaired.
 */

export const JOIN_QUEUE_PER_SERVER = 1000;
export const JOIN_QUEUE_TOTAL = 5000;
/** This many joins within the window pause the join roles. */
export const RAID_JOINS = 50;
const RAID_WINDOW_MS = 60_000;
export const RAID_PAUSE_MS = 10 * 60_000;
/** A join found later than this gets no role. */
const LATE_JOIN_MS = 24 * 60 * 60_000;
/** While the server cannot be judged, its queue waits this long before trying again. */
export const UNAVAILABLE_RETRY_MS = 30_000;
/** A member who cannot be judged for this long is dropped, and counted with those a full queue drops. */
export const UNJUDGED_MAX_MS = 10 * 60_000;
/** Staff hear how many were dropped at most this often. */
const TELL_DROPPED_MS = 10 * 60_000;

export interface JoinQueueOptions {
  readonly roles: Pick<RoleService, 'join'>;
  readonly configuration: Pick<ConfigurationService, 'isModuleEnabled' | 'readSettings'>;
  readonly alerts: Pick<AlertService, 'tell'>;
  readonly logger: Logger;
  readonly now?: () => number;
}

export interface JoinQueue {
  arrived(guildId: string, arrivals: readonly MemberArrival[]): Promise<void>;
  /** Resolves when no role is being given. */
  idle(): Promise<void>;
  /** Drops what waits. */
  stop(): Promise<void>;
}

interface Waiting {
  readonly userId: string;
  /** Since when they could not be judged. */
  since?: number;
  /** Their own change failed: what goes well for others says nothing of it. */
  own?: boolean;
  /** The join roles still to give, fixed at the first try: one that staff take off meanwhile does not come back. */
  roleIds?: string[];
}

interface Server {
  readonly waiting: Waiting[];
  working: Promise<void> | null;
  /** When each of the latest to join did, for the raid pause: a member counts once. */
  readonly joins: Map<string, number>;
  pausedUntil: number;
  dropped: number;
  tellAfter: number;
  timer: NodeJS.Timeout | undefined;
  retry: NodeJS.Timeout | undefined;
}

interface Settings {
  readonly joinRoleIds: readonly string[];
  readonly raidPause: boolean;
  readonly joinRolesSince: string | null;
}

export function createJoinQueue(options: JoinQueueOptions): JoinQueue {
  const { roles, configuration, alerts, logger, now = Date.now } = options;
  const servers = new Map<string, Server>();
  let total = 0;
  let stopped = false;

  const serverOf = (guildId: string) => {
    const known = servers.get(guildId);
    if (known) return known;
    const made: Server = {
      waiting: [],
      working: null,
      joins: new Map(),
      pausedUntil: 0,
      dropped: 0,
      tellAfter: 0,
      timer: undefined,
      retry: undefined,
    };
    servers.set(guildId, made);
    return made;
  };

  const settingsOf = async (guildId: string): Promise<Settings | null> => {
    if (!(await configuration.isModuleEnabled({ guildId, moduleId: 'roles' }))) return null;
    const { value } = await configuration.readSettings({ guildId, moduleId: 'roles' });
    return value as unknown as Settings;
  };

  async function tellDropped(guildId: string, server: Server): Promise<void> {
    if (server.dropped === 0 || stopped) return;
    const wait = server.tellAfter - now();
    if (wait > 0) {
      server.timer ??= setTimeout(() => {
        server.timer = undefined;
        void tellDropped(guildId, server);
      }, wait).unref();
      return;
    }
    const count = server.dropped;
    server.dropped = 0;
    server.tellAfter = now() + TELL_DROPPED_MS;
    await alerts.tell(guildId, { key: 'roles.alerts.dropped', params: { count } });
  }

  // False while nothing can be judged, such as before the mirror is up to date again.
  async function give(guildId: string, { userId }: Waiting, roleIds: string[]): Promise<boolean> {
    for (let [roleId] = roleIds; roleId !== undefined; [roleId] = roleIds) {
      const outcome = await roles.join({ guildId, userId }, roleId);
      if (!outcome.ok && outcome.reasonKey === 'errors.permissions_unavailable') return false;
      roleIds.shift();
    }
    return true;
  }

  // Nobody behind the first can be judged either. Who has waited too long goes; for the rest, it tries again later.
  // Who fails on their own goes only when it is their try that just failed.
  async function wait(guildId: string, server: Server, tried: Waiting): Promise<void> {
    const at = now();
    for (const member of server.waiting) member.since ??= at;
    const kept = server.waiting.filter(
      (member) => (member.own && member !== tried) || at - (member.since ?? at) < UNJUDGED_MAX_MS,
    );
    const gone = server.waiting.length - kept.length;
    server.waiting.splice(0, server.waiting.length, ...kept);
    total -= gone;
    server.dropped += gone;
    server.retry = setTimeout(() => {
      server.retry = undefined;
      start(guildId, server);
    }, UNAVAILABLE_RETRY_MS).unref();
    if (gone > 0) await tellDropped(guildId, server);
  }

  async function work(guildId: string, server: Server): Promise<void> {
    for (let member = server.waiting.shift(); member !== undefined; member = server.waiting.shift()) {
      total -= 1;
      // A join that waited into a pause would get its role during it.
      if (now() < server.pausedUntil) continue;
      let failed = false;
      let read = false;
      try {
        const settings = await settingsOf(guildId);
        read = true;
        member.roleIds ??= [...(settings?.joinRoleIds ?? [])];
        if (await give(guildId, member, member.roleIds)) {
          // The server is judged again: an earlier spell counts against nobody who only waited through it.
          for (const other of server.waiting) if (!other.own) delete other.since;
          continue;
        }
      } catch (error) {
        // A read that fails is one more way not to be able to judge: of the server, or past its settings of the member.
        logger.error('roles.join_failed', { guildId, ...errorSummary(error) });
        failed = true;
        // Their clock starts at their own first failure: only a try of theirs after it can end them.
        if (read && !member.own) {
          member.own = true;
          delete member.since;
        }
      }
      if (stopped) return;
      // A read that may fail for this member alone goes to the tail, so that another is tried next.
      if (failed) server.waiting.push(member);
      else server.waiting.unshift(member);
      total += 1;
      return wait(guildId, server, member);
    }
  }

  // The reference is cleared after it is set, also when the whole queue is skipped without waiting on anything.
  function start(guildId: string, server: Server): void {
    if (server.working || server.retry || stopped || server.waiting.length === 0) return;
    server.working = work(guildId, server).finally(() => {
      server.working = null;
      start(guildId, server);
    });
  }

  // Counts one join; the one that completes the window starts the pause, for those after it.
  async function count(guildId: string, server: Server, userId: string, joinedAt: number): Promise<void> {
    for (const [other, at] of server.joins) if (at <= joinedAt - RAID_WINDOW_MS) server.joins.delete(other);
    server.joins.set(userId, joinedAt);
    if (server.joins.size < RAID_JOINS) return;
    server.joins.clear();
    server.pausedUntil = now() + RAID_PAUSE_MS;
    logger.warn('roles.raid_pause', { guildId });
    await alerts.tell(guildId, { key: 'roles.alerts.raid' });
  }

  function add(guildId: string, server: Server, userId: string): void {
    if (server.waiting.length >= JOIN_QUEUE_PER_SERVER || total >= JOIN_QUEUE_TOTAL) {
      server.dropped += 1;
      return;
    }
    server.waiting.push({ userId });
    total += 1;
  }

  return {
    async arrived(guildId, arrivals) {
      const settings = await settingsOf(guildId);
      if (stopped || !settings || settings.joinRoleIds.length === 0) return;
      const since = Math.max(Date.parse(settings.joinRolesSince ?? '') || 0, now() - LATE_JOIN_MS);
      const due = arrivals
        .map((arrival) => ({ ...arrival, at: Date.parse(arrival.joinedAt ?? '') }))
        // The end of the screening is news at any age; a join only while it is recent.
        .filter(({ kind, at }) => kind === 'screened' || at >= since)
        .sort((first, second) => first.at - second.at);
      const server = serverOf(guildId);
      for (const { userId, kind, pending, at } of due) {
        const paused = now() < server.pausedUntil;
        if (settings.raidPause && !paused && kind === 'joined') await count(guildId, server, userId, at);
        // Unknown counts as still on the rules screening: its end brings the member here again.
        if (!paused && pending === false) add(guildId, server, userId);
      }
      start(guildId, server);
      await tellDropped(guildId, server);
    },
    async idle() {
      const working = () => [...servers.values()].flatMap((server) => server.working ?? []);
      for (let running = working(); running.length > 0; running = working()) await Promise.all(running);
    },
    async stop() {
      stopped = true;
      for (const server of servers.values()) {
        clearTimeout(server.timer);
        clearTimeout(server.retry);
        total -= server.waiting.splice(0).length;
      }
      await this.idle();
    },
  };
}
