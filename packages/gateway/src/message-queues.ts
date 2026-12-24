import type { MessageAction, RecordedEvent, Removal } from '@empirecommunity/bot-contracts';
import { errorSummary, type Logger } from '@empirecommunity/bot-core';

/**
 * The bounded queues of the message pipeline (docs/contracts/messages.md, "Under a flood"). All live in memory; what
 * does not fit is dropped and counted, per server and kind.
 */

export interface QueueLimit {
  readonly total: number;
  readonly perServer: number;
}

export const MESSAGE_LIMITS = {
  /** Events waiting for the switches of their server to be read. */
  waiting: { total: 5000, perServer: 1000 },
  /** New messages still with the guard. */
  handling: { total: 5000, perServer: 1000 },
  /** New messages still with the consumers, apart so that a slow one never keeps a message from the guard. */
  consuming: { total: 5000, perServer: 1000 },
  actions: { total: 500, perServer: 100 },
  records: { total: 5000, perServer: 1000 },
  /** Places of the record queue only a delete takes, once the others are full: it holds ids alone. */
  deletions: { total: 1000, perServer: 200 },
} as const satisfies Record<string, QueueLimit>;

export const RECORD_BATCH = 100;
export const RECORD_DELAY_MS = 1000;
export const DROP_REPORT_MS = 60_000;

/** A bounded number of places, of which one server takes only its share. */
export function createShares({ total, perServer }: QueueLimit) {
  const taken = new Map<string, number>();
  let used = 0;
  return {
    take(guildId: string): boolean {
      const own = taken.get(guildId) ?? 0;
      if (used >= total || own >= perServer) return false;
      used += 1;
      taken.set(guildId, own + 1);
      return true;
    },
    held: (guildId: string): boolean => taken.has(guildId),
    release(guildId: string): void {
      const own = (taken.get(guildId) ?? 0) - 1;
      used -= 1;
      if (own > 0) taken.set(guildId, own);
      else taken.delete(guildId);
    },
  };
}

export type DropKind =
  | 'waiting'
  | 'handling'
  | 'consume'
  | 'action'
  | 'record'
  | 'unreadable'
  | 'unknown_channel'
  | 'switches_failed'
  | 'check_failed'
  | 'consume_failed'
  | 'action_failed'
  | 'record_failed';

/** What a record handler never got, or could not write: it is told of these. */
const RECORD_LOSSES: ReadonlySet<DropKind> = new Set([
  'waiting',
  'record',
  'unreadable',
  'unknown_channel',
  'switches_failed',
  'record_failed',
]);

/**
 * What was lost, counted and told once a minute: a line per message would let a flood, or a database that is down, fill
 * the log. Of a failure only the class and code of the last error are kept.
 */
export function createDropCounter(logger: Logger, unrecorded?: (guildId: string, count: number) => void) {
  const drops = new Map<string, { guildId: string; kind: DropKind; count: number; error?: object }>();
  return {
    add(guildId: string, kind: DropKind, error?: unknown): void {
      const key = `${guildId}:${kind}`;
      const drop = drops.get(key) ?? { guildId, kind, count: 0 };
      drop.count += 1;
      if (error !== undefined) drop.error = errorSummary(error);
      drops.set(key, drop);
    },
    report(): void {
      for (const { guildId, kind, count, error } of drops.values()) {
        logger.warn('messages.dropped', { guildId, kind, count, ...error });
        if (RECORD_LOSSES.has(kind)) unrecorded?.(guildId, count);
      }
      drops.clear();
    },
  };
}

export type DropCounter = ReturnType<typeof createDropCounter>;

/** Ids only, and each takes text away from a log or says why it went. */
const isDeletion = (kind: RecordedEvent['kind']) => kind === 'deleted' || kind === 'removed';

/** An error the database itself sent about the statement: not a lost or refused connection (class 08, 57P). */
function answered(error: unknown): boolean {
  const { severity, code } = error as { severity?: unknown; code?: unknown };
  return typeof severity === 'string' && !/^(08|57P)/.test(String(code));
}

/** One writer, in order of arrival, in batches of up to RECORD_BATCH or what RECORD_DELAY_MS gathered. */
export function createRecordQueue(write: (events: readonly RecordedEvent[]) => Promise<void>, drops: DropCounter) {
  const shares = createShares(MESSAGE_LIMITS.records);
  // A delete lost while its create is written would leave that text unmarked.
  const reserve = createShares(MESSAGE_LIMITS.deletions);
  const queue: RecordedEvent[] = [];
  let timer: NodeJS.Timeout | undefined;
  let writing: Promise<void> | null = null;

  const writeBatches = async () => {
    do {
      const batch = queue.splice(0, RECORD_BATCH);
      for (const { guildId, kind } of batch) {
        if (isDeletion(kind) && reserve.held(guildId)) reserve.release(guildId);
        else shares.release(guildId);
      }
      try {
        await write(batch);
      } catch (refused) {
        // Written again one by one: what cannot be written loses nobody else's. Not once the database stops answering:
        // each try would wait for a connection of its own.
        let failure: unknown = refused;
        // A dropped connection is usually a single one: the batch is tried once more before it is given up.
        if (!answered(failure)) {
          try {
            await write(batch);
            continue;
          } catch (error) {
            failure = error;
          }
        }
        for (const event of batch) {
          if (answered(failure)) {
            try {
              await write([event]);
              continue;
            } catch (error) {
              failure = error;
            }
          }
          drops.add(event.guildId, 'record_failed', failure);
        }
      }
    } while (queue.length >= RECORD_BATCH);
  };

  const arm = () => {
    if (queue.length === 0 || writing) return;
    timer ??= setTimeout(() => void flush(), RECORD_DELAY_MS).unref();
  };

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (queue.length === 0) return writing ?? Promise.resolve();
    return (writing ??= writeBatches().finally(() => {
      writing = null;
      arm();
    }));
  }

  return {
    push(event: RecordedEvent): void {
      const { guildId, kind } = event;
      if (!shares.take(guildId) && !(isDeletion(kind) && reserve.take(guildId))) return drops.add(guildId, 'record');
      queue.push(event);
      if (queue.length >= RECORD_BATCH) void flush();
      else arm();
    },
    flush,
    pending: () => queue.length > 0 || writing !== null,
  };
}

/** One lane per server, so that a server whose calls wait on Discord does not hold the others. */
export function createActionQueue(drops: DropCounter, removed: (guildId: string, removal: Removal) => void) {
  const shares = createShares(MESSAGE_LIMITS.actions);
  const lanes = new Map<string, Promise<void>>();
  return {
    push(guildId: string, action: MessageAction): void {
      if (!shares.take(guildId)) return drops.add(guildId, 'action');
      const next: Promise<void> = (lanes.get(guildId) ?? Promise.resolve())
        .then(action)
        .then((removal) => {
          if (removal) removed(guildId, removal);
        })
        .catch((error: unknown) => drops.add(guildId, 'action_failed', error))
        .finally(() => {
          shares.release(guildId);
          if (lanes.get(guildId) === next) lanes.delete(guildId);
        });
      lanes.set(guildId, next);
    },
    running: () => [...lanes.values()],
  };
}
