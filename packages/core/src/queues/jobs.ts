import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { JOBS_SCHEMA, type Pool } from '@empirecommunity/bot-db';
import { type ConstructorOptions, type Job, PgBoss } from 'pg-boss';

import { errorSummary, type Logger } from '../logger.js';
import { collectQueues } from './declarations.js';
import {
  assertJobData,
  type JobData,
  parseScheduleOptions,
  parseSendOptions,
  type ScheduleOptions,
  type SendOptions,
} from './payload.js';

/** What both the bot and the migrate step set: no schema creation, no statistics, warnings or instance registry. */
export function baseBossOptions(pool: Pick<Pool, 'query'>) {
  return {
    db: {
      // pg returns one result per statement for a multi-statement query, which pg-boss relies on.
      executeSql: (text: string, values?: unknown[]) => pool.query(text, values),
    },
    schema: JOBS_SCHEMA,
    createSchema: false,
    persistWarnings: false,
    persistQueueStats: false,
    registerInstance: false,
    // Index maintenance needs ownership and is the operator's.
    reindex: false,
  } satisfies ConstructorOptions;
}

export function botBossOptions(pool: Pick<Pool, 'query'>): ConstructorOptions {
  return {
    ...baseBossOptions(pool),
    migrate: false,
    supervise: true,
    schedule: true,
    // Finished jobs are deleted within an hour of their retention ending, not within a day.
    maintenanceIntervalSeconds: 60 * 60,
  };
}

export class MissingQueueError extends Error {
  readonly code = 'missing_queue';
  readonly context: Readonly<{ queues: readonly string[] }>;

  constructor(queues: readonly string[]) {
    super(`declared queues not created by migrate: ${queues.join(', ')}`);
    this.name = 'MissingQueueError';
    this.context = { queues };
  }
}

/** Thrown by a handler to end its job with this code. Nothing else of the error is stored. */
export class JobFailure extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'JobFailure';
    this.code = code;
  }
}

export interface JobContext {
  readonly id: string;
  readonly data: JobData;
  /** Aborted when the job runs out of time or the process stops. */
  readonly signal: AbortSignal;
}

export type JobHandler = (job: JobContext) => Promise<void>;

const CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function failureCode(error: unknown): string {
  const { code } = errorSummary(error);
  return code !== 'none' && CODE.test(code) ? code : 'handler_failed';
}

/**
 * Runs a handler so that what pg-boss stores is a code and nothing else: no result, no message, no stack. The job is
 * failed here shortly before pg-boss would fail it with its own error text.
 */
export async function runJob(
  job: Pick<Job<unknown>, 'id' | 'data' | 'signal'> & { expireInSeconds: number },
  handler: JobHandler,
  onFailure: (code: string) => void,
): Promise<void> {
  const limitMs = job.expireInSeconds * 1000;
  const timeout = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timeout.abort();
      reject(new JobFailure('job_timeout'));
    }, limitMs - Math.min(1000, limitMs / 10));
  });
  try {
    const signal = AbortSignal.any([job.signal, timeout.signal]);
    const data = job.data ?? {};
    assertJobData(data);
    await Promise.race([handler({ id: job.id, data, signal }), expired]);
  } catch (error) {
    const code = failureCode(error);
    onFailure(code);
    // A plain object on purpose: pg-boss stores what is thrown, and an Error would carry its message and stack.
    throw { code };
  } finally {
    clearTimeout(timer);
  }
}

export interface Jobs {
  start(): Promise<void>;
  send(queue: string, data: JobData, options?: SendOptions): Promise<string | null>;
  schedule(queue: string, cron: string, data: JobData, options?: ScheduleOptions): Promise<void>;
  unschedule(queue: string, key?: string): Promise<void>;
  work(queue: string, handler: JobHandler): Promise<void>;
  stop(): Promise<void>;
}

export interface JobsSettings {
  readonly pool: Pick<Pool, 'query'>;
  readonly manifests: readonly ModuleManifest[];
  readonly logger: Logger;
  readonly pollingIntervalSeconds?: number;
}

/**
 * The queues of bot. It sends, schedules and works, and never creates, changes or deletes a queue: the pg-boss
 * instance is not handed out.
 */
export function createJobs({ pool, manifests, logger, pollingIntervalSeconds = 2 }: JobsSettings): Jobs {
  const queues = collectQueues(manifests);
  const boss = new PgBoss(botBossOptions(pool));
  boss.on('error', (error) => logger.error('jobs.error', { error: errorSummary(error) }));
  // The warning text and data can quote SQL and values: only its arrival is logged.
  boss.on('warning', () => logger.warn('jobs.warning'));

  const declared = (name: string): string => {
    if (!queues.some((queue) => queue.name === name)) throw new MissingQueueError([name]);
    return name;
  };

  return {
    async start() {
      await boss.start();
      const found = await Promise.all(queues.map(async ({ name }) => [name, await boss.getQueue(name)] as const));
      const missing = found.filter(([, queue]) => !queue).map(([name]) => name);
      if (missing.length === 0) return;
      await boss.stop({ graceful: false });
      throw new MissingQueueError(missing);
    },
    async send(queue, data, options = {}) {
      assertJobData(data);
      return boss.send(declared(queue), data, parseSendOptions(options));
    },
    async schedule(queue, cron, data, options = {}) {
      assertJobData(data);
      await boss.schedule(declared(queue), cron, data, parseScheduleOptions(cron, options));
    },
    async unschedule(queue, key) {
      await boss.unschedule(declared(queue), key);
    },
    async work(queue, handler) {
      await boss.work(declared(queue), { pollingIntervalSeconds, includeMetadata: true }, async (jobs) => {
        for (const job of jobs) {
          await runJob(job, handler, (code) => logger.warn('job.failed', { queue, jobId: job.id, code }));
        }
      });
    },
    async stop() {
      await boss.stop({ close: false, graceful: true, timeout: 10_000 });
    },
  };
}
