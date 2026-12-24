import type {
  LostCommand,
  MemberArrival,
  MemberDeparture,
  MirrorChannel,
  MirrorGuild,
  MirrorRole,
  MirrorStore,
} from "@empirecommunity/bot-contracts";
import { errorSummary, type Logger } from "@empirecommunity/bot-core";
import type { z } from "zod";

import { createLimit } from "./limit.js";
import { createMemberSync, type MemberSync } from "./member-sync.js";
import { payloads } from "./mirror-payloads.js";
import { pause } from "./pause.js";

/**
 * Keeps the mirror of the servers the bot is in (docs/contracts/permissions.md, "Role mirror"). The writes of one
 * server run one at a time, in the order the gateway sent what causes them.
 */

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

export interface MirrorDependencies {
  readonly store: MirrorStore;
  readonly logger: Logger;
  /** Ends the retries: the process is stopping. */
  readonly signal: AbortSignal;
  isAllowedGuild(guildId: string): boolean;
  /** A removal just left these commands with nothing they allow. */
  lost(guildId: string, commands: readonly LostCommand[]): void;
  /** New memberships and screening ends, after they are written. */
  arrived?(guildId: string, arrivals: readonly MemberArrival[]): void;
  /** A member left, after it is written. */
  left?(guildId: string, departure: MemberDeparture): void;
  /** A role was made or changed, after it is written. */
  roleChanged?(guildId: string): void;
  /** Sends Request Guild Members for all members; throws when it cannot. */
  requestMembers(shardId: number, guildId: string, nonce: string): void;
}

export interface Mirror {
  /** One gateway dispatch, as received. READY opens a new session of its shard; a resume does not send it. */
  dispatch(type: string, data: unknown, shardId: number): void;
  /** No server is fresh until synchronized again. Retried until done. */
  markAllStale(): Promise<void>;
  /** Writes the heartbeat of every server in step, and starts again for those a write failed on. */
  heartbeat(): Promise<void>;
  /** Resolves when no write is pending. */
  idle(): Promise<void>;
  stop(): Promise<void>;
}

interface Server {
  readonly guildId: string;
  shardId: number;
  presence: "present" | "unavailable" | "gone";
  /** A write failed: the rows are behind until it is done again. */
  dirty: boolean;
  /** A payload could not be read: not fresh until Discord sends the server again. */
  broken: boolean;
  /** Arrivals written while the member list is still to be saved; null once it is. */
  held: MemberArrival[] | null;
  /** Everything but the members, as of the last dispatch. */
  details: Pick<MirrorGuild, "name" | "ownerId" | "joinedAt">;
  roles: Map<string, MirrorRole>;
  channels: Map<string, MirrorChannel>;
  tail: Promise<void>;
}

/** Half of the pool of `bot`: the permission check of an interaction must not wait behind a restart. */
export const MAX_WRITES = 5;
const MAX_HELD = 10_000;

interface Context {
  readonly deps: MirrorDependencies;
  readonly limit: ReturnType<typeof createLimit>;
  readonly servers: Map<string, Server>;
  barrier: Promise<void>;
  /** Sessions whose preparation is not done: until then rows of the previous one may still read as fresh. */
  preparing: number;
  sync: MemberSync;
}

const newServer = (guildId: string, shardId: number): Server => ({
  guildId,
  shardId,
  presence: "unavailable",
  dirty: false,
  broken: false,
  held: [],
  details: { name: "", ownerId: "", joinedAt: null },
  roles: new Map(),
  channels: new Map(),
  tail: Promise.resolve(),
});

function enqueue(
  context: Context,
  server: Server,
  write: (store: MirrorStore) => Promise<void>,
): void {
  const { barrier, deps } = context;
  server.tail = server.tail
    .then(() => barrier)
    .then(() => context.limit(() => write(deps.store)))
    .catch((error: unknown) => {
      server.dirty = true;
      deps.logger.error("mirror.write_failed", {
        guildId: server.guildId,
        ...errorSummary(error),
      });
      // At once, if the database still answers: rows that missed a change must not pass for fresh.
      return deps.store.markStale(server.guildId).catch(() => undefined);
    });
}

// A removal that leaves a command with nothing it allows is told at once: afterwards it cannot be told apart.
function removal(
  context: Context,
  server: Server,
  write: (store: MirrorStore) => Promise<readonly LostCommand[]>,
) {
  enqueue(context, server, async (store) => {
    const lost = await write(store);
    if (lost.length > 0) context.deps.lost(server.guildId, lost);
  });
}

function saveAll(context: Context, server: Server): void {
  server.dirty = false;
  const guild: MirrorGuild = {
    guildId: server.guildId,
    ...server.details,
    roles: [...server.roles.values()],
    channels: [...server.channels.values()],
  };
  removal(context, server, (store) => {
    // Until the list is in, the mirror is not fresh and every role change would be refused.
    server.held ??= [];
    return store.saveGuild(guild);
  });
  context.sync.schedule(server.guildId);
}

function markLeft(context: Context, server: Server): void {
  server.dirty = false;
  enqueue(context, server, (store) => store.markLeft(server.guildId));
}

function onGuildCreate(
  context: Context,
  data: z.output<typeof payloads.guild>,
  shardId: number,
): void {
  // The bot is leaving such a server: nothing of it is stored.
  if (!context.deps.isAllowedGuild(data.id)) return;
  const server = context.servers.get(data.id) ?? newServer(data.id, shardId);
  context.servers.set(data.id, server);
  server.shardId = shardId;
  server.presence = "present";
  server.broken = false;
  server.details = {
    name: data.name,
    ownerId: data.owner_id,
    joinedAt: data.joined_at ?? null,
  };
  server.roles = new Map(data.roles.map((role) => [role.roleId, role]));
  server.channels = new Map(
    data.channels.map((channel) => [channel.channelId, channel]),
  );
  saveAll(context, server);
}

// An outage is not a departure: nothing is written, and without a heartbeat the server stops being fresh by itself.
function onGuildDelete(
  context: Context,
  data: z.output<typeof payloads.guildDelete>,
  shardId: number,
): void {
  context.sync.cancel(data.id);
  const known = context.servers.get(data.id);
  if (data.unavailable) {
    if (known) known.presence = "unavailable";
    return;
  }
  const server = known ?? newServer(data.id, shardId);
  context.servers.set(data.id, server);
  server.presence = "gone";
  markLeft(context, server);
}

type Handler = (context: Context, data: unknown, shardId: number) => void;

// A change inside a server the mirror holds.
function within<S extends z.ZodType>(
  schema: S,
  guildOf: (data: z.output<S>) => string,
  apply: (
    context: Context,
    server: Server,
    data: z.output<S>,
    raw: unknown,
  ) => void,
): Handler {
  return (context, raw) => {
    const data = schema.parse(raw);
    const server = context.servers.get(guildOf(data));
    if (server?.presence === "present") apply(context, server, data, raw);
  };
}

const byGuildId = (data: { guild_id: string }) => data.guild_id;

const saveRole = within(
  payloads.role,
  byGuildId,
  (context, server, { role }) => {
    server.roles.set(role.roleId, role);
    enqueue(context, server, async (store) => {
      await store.saveRole(server.guildId, role);
      context.deps.roleChanged?.(server.guildId);
    });
  },
);

const saveChannel = within(
  payloads.channel,
  byGuildId,
  (context, server, _, raw) => {
    const channel = payloads.channelBody.parse(raw);
    server.channels.set(channel.channelId, channel);
    enqueue(context, server, (store) =>
      store.saveChannel(server.guildId, channel),
    );
  },
);

const saveMember = within(
  payloads.member,
  byGuildId,
  (context, server, _, raw) => {
    const member = payloads.memberBody.parse(raw);
    context.sync.change(server.guildId, member.userId, member);
    enqueue(context, server, async (store) => {
      const arrival = await store.saveMember(server.guildId, member);
      if (!arrival) return;
      if (!server.held) context.deps.arrived?.(server.guildId, [arrival]);
      else if (server.held.length < MAX_HELD) server.held.push(arrival);
    });
  },
);

const HANDLERS: Readonly<Record<string, Handler>> = {
  GUILD_CREATE(context, raw, shardId) {
    // During an outage Discord may send the server without its content.
    if ((raw as { unavailable?: unknown }).unavailable === true) return;
    onGuildCreate(context, payloads.guild.parse(raw), shardId);
  },
  GUILD_DELETE: (context, raw, shardId) =>
    onGuildDelete(context, payloads.guildDelete.parse(raw), shardId),
  GUILD_UPDATE: within(
    payloads.guildUpdate,
    (data) => data.id,
    (context, server, { name, owner_id: ownerId }) => {
      server.details = { ...server.details, name, ownerId };
      enqueue(context, server, (store) =>
        store.updateGuild(server.guildId, { name, ownerId }),
      );
    },
  ),
  GUILD_ROLE_CREATE: saveRole,
  GUILD_ROLE_UPDATE: saveRole,
  GUILD_ROLE_DELETE: within(
    payloads.roleDelete,
    byGuildId,
    (context, server, { role_id: roleId }) => {
      server.roles.delete(roleId);
      removal(context, server, (store) =>
        store.deleteRole(server.guildId, roleId),
      );
    },
  ),
  CHANNEL_CREATE: saveChannel,
  CHANNEL_UPDATE: saveChannel,
  CHANNEL_DELETE: within(
    payloads.channel,
    byGuildId,
    (context, server, _, raw) => {
      const { channelId } = payloads.channelBody.parse(raw);
      server.channels.delete(channelId);
      removal(context, server, (store) =>
        store.deleteChannel(server.guildId, channelId),
      );
    },
  ),
  GUILD_MEMBER_ADD: saveMember,
  GUILD_MEMBER_UPDATE: saveMember,
  GUILD_MEMBER_REMOVE: within(
    payloads.memberRemove,
    byGuildId,
    (context, server, { user }) => {
      context.sync.change(server.guildId, user.id, null);
      enqueue(context, server, async (store) => {
        const removed = await store.removeMember(server.guildId, user.id);
        // Who left before the list was read is not announced as arriving.
        if (server.held)
          server.held = server.held.filter(({ userId }) => userId !== user.id);
        if (!removed) return;
        const { id: userId, username = "", bot = false } = user;
        context.deps.left?.(server.guildId, {
          userId,
          username,
          bot,
          pending: removed.pending,
        });
      });
    },
  ),
  GUILD_MEMBERS_CHUNK: (context, raw) =>
    context.sync.chunk(payloads.membersChunk.parse(raw)),
  RATE_LIMITED(context, raw) {
    const {
      opcode,
      retry_after: seconds,
      meta,
    } = payloads.rateLimited.parse(raw);
    // 8 is Request Guild Members, the only request of the mirror.
    if (opcode === 8)
      context.sync.rateLimited(meta.guild_id, meta.nonce, seconds);
  },
};

// The server stops being fresh: what the unreadable payload changed is unknown.
function unreadable(
  context: Context,
  type: string,
  data: unknown,
  error: unknown,
): void {
  const { guild_id: guildId, id } = (data ?? {}) as {
    guild_id?: unknown;
    id?: unknown;
  };
  const server = context.servers.get(String(guildId ?? id));
  context.deps.logger.error("mirror.invalid_event", {
    dispatch: type,
    ...(server && { guildId: server.guildId }),
    ...errorSummary(error),
  });
  if (!server) return;
  server.broken = true;
  enqueue(context, server, (store) => store.markStale(server.guildId));
}

// Until it is done, rows could pass for fresh or for present: a failure is retried, not skipped.
async function persist(
  { logger, signal }: MirrorDependencies,
  event: string,
  write: () => Promise<void>,
) {
  for (
    let wait = FIRST_RETRY_MS;
    !signal.aborted;
    wait = Math.min(wait * 2, MAX_RETRY_MS)
  ) {
    try {
      await write();
      return;
    } catch (error) {
      logger.error(event, errorSummary(error));
      await pause(wait, signal);
    }
  }
}

const markAllStale = (deps: MirrorDependencies) =>
  persist(deps, "mirror.mark_stale_failed", () => deps.store.markAllStale());

// READY lists every server of the shard: a known one that is not there was left while the bot was away. This runs after
// the writes already queued and before any that follows.
async function prepareSession(
  deps: MirrorDependencies,
  data: unknown,
): Promise<void> {
  await markAllStale(deps);
  const ready = payloads.ready.safeParse(data);
  if (!ready.success) {
    deps.logger.error("mirror.invalid_event", {
      dispatch: "READY",
      ...errorSummary(ready.error),
    });
    return;
  }
  const [id, count] = ready.data.shard ?? [0, 1];
  const present = ready.data.guilds.map((guild) => guild.id);
  await persist(deps, "mirror.mark_left_failed", () =>
    deps.store.markLeftExcept(present, { id, count }),
  );
}

// Every server is stale now: those of the shard come again from Discord, the others are synchronized again.
function openSession(context: Context, data: unknown, shardId: number): void {
  context.sync.cancelAll();
  const before = [
    context.barrier,
    ...[...context.servers.values()].map(({ tail }) => tail),
  ];
  context.preparing += 1;
  context.barrier = Promise.all(before)
    .then(() => prepareSession(context.deps, data))
    .catch((error: unknown) =>
      context.deps.logger.error("mirror.session_failed", errorSummary(error)),
    )
    .finally(() => (context.preparing -= 1));
  for (const server of context.servers.values()) {
    if (server.presence !== "present") continue;
    if (server.shardId === shardId) server.presence = "unavailable";
    else saveAll(context, server);
  }
}

function createSync(context: Context): MemberSync {
  const { deps, servers } = context;
  return createMemberSync({
    request: (guildId, nonce) =>
      deps.requestMembers(servers.get(guildId)?.shardId ?? 0, guildId, nonce),
    complete(guildId, members) {
      const server = servers.get(guildId);
      if (!server) return;
      enqueue(context, server, async (store) => {
        // Never fresh over a write that failed or a server that is gone.
        if (server.dirty || server.broken || server.presence !== "present")
          return;
        const written = await store.saveMemberList(guildId, members);
        // What waited for the list goes with what the list found.
        const arrivals = [...(server.held ?? []), ...written];
        server.held = null;
        if (arrivals.length > 0) deps.arrived?.(guildId, arrivals);
        context.sync.saved(guildId);
        // Roles may have changed while the bot was away, its own among them.
        deps.roleChanged?.(guildId);
        deps.logger.info("mirror.synced", { guildId, members: members.length });
      });
    },
    failed: (guildId, cause) =>
      deps.logger.warn("mirror.sync_failed", { guildId, cause }),
  });
}

async function beat(context: Context): Promise<void> {
  if (context.preparing > 0) return;
  const servers = [...context.servers.values()];
  // Taken before anything is written again, so a server that is behind gets no heartbeat now.
  const inStep = servers
    .filter((s) => s.presence === "present" && !s.dirty && !s.broken)
    .map((s) => s.guildId);
  for (const server of servers.filter(({ dirty }) => dirty)) {
    if (server.presence === "present") saveAll(context, server);
    else if (server.presence === "gone") markLeft(context, server);
  }
  if (inStep.length === 0) return;
  try {
    await context.deps.store.heartbeat(inStep);
  } catch (error) {
    context.deps.logger.warn("mirror.heartbeat_failed", errorSummary(error));
  }
}

export function createMirror(deps: MirrorDependencies): Mirror {
  const servers = new Map<string, Server>();
  const limit = createLimit(MAX_WRITES);
  const context = {
    deps,
    limit,
    servers,
    barrier: Promise.resolve(),
    preparing: 0,
  } as Context;
  context.sync = createSync(context);
  const idle = async () => {
    await context.barrier;
    await Promise.all([...servers.values()].map(({ tail }) => tail));
  };
  let stopped = false;

  return {
    dispatch(type, data, shardId) {
      if (stopped) return;
      if (type === "READY") return openSession(context, data, shardId);
      const handler = Object.hasOwn(HANDLERS, type)
        ? HANDLERS[type]
        : undefined;
      if (!handler) return;
      try {
        handler(context, data, shardId);
      } catch (error) {
        unreadable(context, type, data, error);
      }
    },
    markAllStale: () => markAllStale(deps),
    heartbeat: () => (stopped ? Promise.resolve() : beat(context)),
    idle,
    async stop() {
      stopped = true;
      context.sync.stop();
      await idle();
    },
  };
}
