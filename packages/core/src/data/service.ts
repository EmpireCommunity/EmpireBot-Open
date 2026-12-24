import { createHmac, randomBytes } from 'node:crypto';

import type { DataContext, ModuleData, ModuleManifest, Person } from '@empirecommunity/bot-contracts';
import {
  closeExportRequest,
  completeEraseRequest,
  confirmEraseRequest,
  databaseNow,
  type EraseConfirmation,
  hasTombstone,
  loadDueServers,
  loadPendingErase,
  loadPendingEraseIds,
  loadTombstones,
  lockDueServer,
  openEraseRequest,
  openExportRequest,
  type PendingErase,
  type Pool,
  purgeByAge,
  saveTombstone,
  type Tombstone,
  transaction,
} from '@empirecommunity/bot-db';

import { errorSummary, type Logger } from '../logger.js';
import type { Secret } from '../secret.js';
import { type ExportFile, exportFiles, type ModuleExport } from './export-files.js';
import { createTurns } from './turns.js';
import { instantOf } from './tombstones.js';

/**
 * A member's own data: export, erase, the retention purge and the tombstones (docs/contracts/data.md). Every installed
 * module takes part, enabled or not, and the core goes last. Nothing here logs whose data it was or what it held.
 */

export type ExportOutcome =
  | { readonly ok: true; readonly requestId: string; readonly files: AsyncIterable<ExportFile> }
  | { readonly ok: false; readonly retryAfterSeconds: number };

export interface DataService {
  /**
   * Once per hour and member. The files are made as they are asked for; the caller says afterwards whether they reached
   * the member.
   */
  export(person: Person, maxFileBytes: number): Promise<ExportOutcome>;
  exportDelivered(requestId: string, delivered: boolean): Promise<void>;
  /** Records the request and answers its id; nothing is deleted before it is confirmed. */
  requestErase(person: Person): Promise<string>;
  /**
   * Confirmed only when this member asked, in this server, less than 5 minutes ago, and no other deletion of theirs is
   * running or was confirmed within the hour.
   */
  confirmErase(person: Person, requestId: string): Promise<EraseConfirmation>;
  /** The job of a confirmed request. Throws when a module fails, so that the request stays open and is retried. */
  runErase(requestId: string): Promise<void>;
  /** Queues again every confirmed request that has not run. */
  resumeErases(): Promise<void>;
  /**
   * The daily job. Every part runs whatever the others do; throws at the end when one failed. `signal` stops it
   * between two batches, and it then throws.
   */
  purge(signal?: AbortSignal): Promise<void>;
  /**
   * What is past its age and nothing else: no departed member or server, whom a restored database may wrongly hold as
   * gone. Throws at the end when a part failed.
   */
  expire(): Promise<void>;
  tombstones(): Promise<Tombstone[]>;
  /** Runs the erase of each entry the database does not hold, on a restored database. */
  applyTombstones(tombstones: readonly Tombstone[]): Promise<void>;
}

export interface DataServiceOptions {
  readonly pool: Pool;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly pseudonymKey: Secret;
  /** How long a tombstone is kept. */
  readonly tombstoneDays: number;
  /** Queues the job that runs a confirmed request. */
  readonly enqueueErase: (requestId: string) => Promise<void>;
  readonly logger: Logger;
  readonly now?: () => Date;
}

interface Installed {
  readonly moduleId: string;
  readonly data: ModuleData;
}

interface Runner {
  readonly options: DataServiceOptions;
  readonly context: DataContext;
  readonly modules: readonly Installed[];
  readonly core: Installed;
  readonly now: () => Date;
  /** Exports that make files at once: each holds up to a file and its pages, and the process is small. */
  readonly exportTurn: () => Promise<() => void>;
}

const EXPORTS_AT_ONCE = 2;

function runnerOf(options: DataServiceOptions): Runner {
  const { pool, manifests, pseudonymKey, now = () => new Date() } = options;
  const installed = manifests.map(({ id, data }) => ({ moduleId: id, data }));
  const core = installed.find(({ moduleId }) => moduleId === 'core');
  if (!core) throw new Error('the manifest of the core is missing');
  const context: DataContext = {
    db: pool,
    pseudonymOf: ({ guildId, userId }) =>
      `p:${createHmac('sha256', pseudonymKey.reveal()).update(`${guildId}:${userId}`).digest('hex')}`,
  };
  const exportTurn = createTurns(EXPORTS_AT_ONCE);
  return { options, context, modules: installed.filter((one) => one !== core), core, now, exportTurn };
}

// One transaction per module, the core last: a failure leaves the request open and what was done stays done.
async function erasePerson(
  runner: Runner,
  { person, at }: PendingErase,
  after: (tx: Parameters<ModuleData['erase']>[3]) => Promise<void>,
) {
  const { pool } = runner.options;
  for (const { data } of runner.modules) {
    await transaction(pool, (tx) => data.erase(runner.context, person, at, tx));
  }
  await transaction(pool, async (tx) => {
    await runner.core.data.erase(runner.context, person, at, tx);
    await after(tx);
  });
}

// Each module is asked when the files get to it.
async function* exportedModules(runner: Runner, person: Person): AsyncGenerator<ModuleExport> {
  for (const { moduleId, data } of [runner.core, ...runner.modules]) {
    const found = data.export(runner.context, person);
    yield { moduleId, sections: Symbol.asyncIterator in found ? found : await found };
  }
}

async function* exportedFiles(
  runner: Runner,
  person: Person,
  requestId: string,
  maxFileBytes: number,
): AsyncGenerator<ExportFile> {
  const { pool, logger } = runner.options;
  let files = 0;
  let bytes = 0;
  const done = await runner.exportTurn();
  try {
    for await (const file of exportFiles(person, exportedModules(runner, person), runner.now(), maxFileBytes)) {
      files += 1;
      bytes += Buffer.byteLength(file.content);
      yield file;
    }
  } catch (error) {
    await closeExportRequest(pool, requestId, false);
    throw error;
  } finally {
    done();
  }
  logger.info('data.exported', { requestId, files, bytes });
}

async function exportPerson(runner: Runner, person: Person, maxFileBytes: number): Promise<ExportOutcome> {
  const requestId = randomBytes(16).toString('base64url');
  const wait = await openExportRequest(runner.options.pool, person, requestId);
  if (wait !== null) return { ok: false, retryAfterSeconds: wait };
  return { ok: true, requestId, files: exportedFiles(runner, person, requestId, maxFileBytes) };
}

type Hook = ModuleData['purge'];

// A hook removes what one transaction can, and is run again, each run committed, until one removes none: a backlog
// keeps its progress whatever stops it.
async function inBatches(runner: Runner, hook: Hook, at: Date, signal?: AbortSignal): Promise<void> {
  let deleted: number;
  do {
    signal?.throwIfAborted();
    ({ deleted } = await transaction(runner.options.pool, (tx) => hook(runner.context, at, tx)));
  } while (deleted > 0);
}

async function purgeModules(runner: Runner, at: Date, failed: (part: string, error: unknown) => void, signal?: AbortSignal) {
  let complete = true;
  for (const { moduleId, data } of runner.modules) {
    try {
      await inBatches(runner, data.purge, at, signal);
    } catch (error) {
      signal?.throwIfAborted();
      complete = false;
      failed(moduleId, error);
    }
  }
  // The core removes the members the others find their rows by: not before every module has run.
  if (!complete) return;
  try {
    await inBatches(runner, runner.core.data.purge, at, signal);
  } catch (error) {
    signal?.throwIfAborted();
    failed('core', error);
  }
}

// Every part runs; what failed is logged as it does, and the first failure is thrown at the end.
function failures(logger: Logger) {
  let failure: unknown;
  return {
    failed(part: string, error: unknown, guildId?: string) {
      failure ??= error;
      logger.error('data.purge_failed', { part, ...(guildId && { guildId }), ...errorSummary(error) });
    },
    throwFirst() {
      if (failure !== undefined) throw failure;
    },
  };
}

async function expireAll(runner: Runner): Promise<void> {
  const { pool, logger, tombstoneDays } = runner.options;
  const at = runner.options.now ? runner.options.now() : await databaseNow(pool);
  const { failed, throwFirst } = failures(logger);
  for (const { moduleId, data } of [...runner.modules, runner.core]) {
    const { expire } = data;
    if (!expire) continue;
    try {
      await inBatches(runner, expire, at);
    } catch (error) {
      failed(moduleId, error);
    }
  }
  try {
    await transaction(pool, (tx) => purgeByAge(tx, at, tombstoneDays));
  } catch (error) {
    failed('retention', error);
  }
  throwFirst();
}

// One transaction for a whole server, with its row locked: everything of it goes, or nothing does.
async function purgeServer(runner: Runner, guildId: string, at: Date): Promise<boolean> {
  return transaction(runner.options.pool, async (tx) => {
    if (!(await lockDueServer(tx, guildId, at))) return false;
    for (const { data } of [...runner.modules, runner.core]) await data.eraseGuild(runner.context, guildId, tx);
    return true;
  });
}

async function purgeAll(runner: Runner, signal?: AbortSignal): Promise<void> {
  const { pool, logger, tombstoneDays } = runner.options;
  // The database's clock dates what is purged here, so it decides what is old, unless a test injects one.
  const at = runner.options.now ? runner.options.now() : await databaseNow(pool);
  const { failed, throwFirst } = failures(logger);
  await purgeModules(runner, at, failed, signal);
  try {
    await transaction(pool, (tx) => purgeByAge(tx, at, tombstoneDays));
  } catch (error) {
    failed('retention', error);
  }
  for (const guildId of await loadDueServers(pool, at)) {
    signal?.throwIfAborted();
    try {
      if (await purgeServer(runner, guildId, at)) logger.info('data.server_purged', { guildId });
    } catch (error) {
      failed('server', error, guildId);
    }
  }
  throwFirst();
}

export function createDataService(options: DataServiceOptions): DataService {
  const runner = runnerOf(options);
  const { pool, logger, enqueueErase } = options;

  // A request that could not be queued stays pending: the next start and the daily purge queue it.
  const enqueue = async (requestId: string) => {
    try {
      await enqueueErase(requestId);
    } catch (error) {
      logger.error('data.erase_not_queued', { requestId, ...errorSummary(error) });
    }
  };
  const resumeErases = async () => {
    for (const requestId of await loadPendingEraseIds(pool)) await enqueue(requestId);
  };

  return {
    export: (person, maxFileBytes) => exportPerson(runner, person, maxFileBytes),
    exportDelivered: (requestId, delivered) => closeExportRequest(pool, requestId, delivered),
    async requestErase(person) {
      const requestId = randomBytes(16).toString('base64url');
      await openEraseRequest(pool, person, requestId);
      return requestId;
    },
    async confirmErase(person, requestId) {
      const outcome = await confirmEraseRequest(pool, person, requestId);
      if (outcome.status === 'confirmed') await enqueue(requestId);
      return outcome;
    },
    async runErase(requestId) {
      const pending = await loadPendingErase(pool, requestId);
      if (!pending) return;
      await erasePerson(runner, pending, (tx) => completeEraseRequest(tx, requestId));
      logger.info('data.erased', { requestId });
    },
    resumeErases,
    async purge(signal) {
      // First, so that a failing purge never leaves a confirmed deletion waiting.
      await resumeErases();
      await purgeAll(runner, signal);
    },
    expire: () => expireAll(runner),
    tombstones: () => loadTombstones(pool),
    async applyTombstones(tombstones) {
      let applied = 0;
      for (const tombstone of tombstones) {
        // Held means done, or queued and run by the bot: what the member did since is not deleted again.
        if (await hasTombstone(pool, tombstone)) continue;
        const { guildId, userId } = tombstone;
        const pending = { person: { guildId, userId }, at: instantOf(tombstone.at) };
        await erasePerson(runner, pending, (tx) => saveTombstone(tx, tombstone));
        applied += 1;
      }
      logger.info('data.tombstones_applied', { count: applied, skipped: tombstones.length - applied });
    },
  };
}
