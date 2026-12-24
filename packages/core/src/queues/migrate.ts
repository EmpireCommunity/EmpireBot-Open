import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import {
  type ConnectionSettings,
  grantJobsRights,
  type MigrationSeries,
  type Pool,
  runMigrations,
  setCaseRetention,
  setMemberGraceDays,
  setMessageLogRetention,
  withOwnerSession,
} from '@empirecommunity/bot-db';
import { PgBoss } from 'pg-boss';

import { errorSummary, type Logger } from '../logger.js';
import { collectQueues, type EffectiveQueue } from './declarations.js';
import { baseBossOptions } from './jobs.js';

const INDEX_BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const INDEX_BUILD_POLL_MS = 1000;

export class JobsUpgradeError extends Error {
  readonly code: 'index_build_unfinished' | 'queue_policy_changed';
  readonly context: Readonly<Record<string, string | number>>;

  constructor(code: JobsUpgradeError['code'], context: Readonly<Record<string, string | number>>) {
    super(`jobs upgrade failed: ${code} ${JSON.stringify(context)}`);
    this.name = 'JobsUpgradeError';
    this.code = code;
    this.context = context;
  }
}

export interface BuildStatus {
  readonly status: string;
  readonly count: number;
}

/**
 * pg-boss leaves some index builds of an upgrade to run in the background, and only an instance with migrate on runs
 * them. The step ends when every one is completed, and fails otherwise.
 */
export async function waitForIndexBuilds(
  readStatus: () => Promise<readonly BuildStatus[]>,
  { timeoutMs = INDEX_BUILD_TIMEOUT_MS, now = Date.now, sleep = (ms: number) => delay(ms) } = {},
): Promise<void> {
  const deadline = now() + timeoutMs;
  for (;;) {
    const unfinished = (await readStatus()).filter(({ status, count }) => status !== 'completed' && count > 0);
    if (unfinished.length === 0) return;
    if (now() >= deadline) {
      const remaining = unfinished.reduce((total, { count }) => total + count, 0);
      throw new JobsUpgradeError('index_build_unfinished', { remaining });
    }
    await sleep(INDEX_BUILD_POLL_MS);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function provision(boss: PgBoss, { name, policy, options }: EffectiveQueue): Promise<void> {
  const existing = await boss.getQueue(name);
  const { deadLetter, ...rest } = options;
  if (!existing) {
    await boss.createQueue(name, { ...rest, policy, ...(deadLetter === null ? {} : { deadLetter }) });
    return;
  }
  // Policy and partitioning cannot change: that takes a new queue name.
  if (existing.policy !== policy) throw new JobsUpgradeError('queue_policy_changed', { queue: name });
  await boss.updateQueue(name, { ...rest, deadLetter } as Parameters<PgBoss['updateQueue']>[1]);
}

/** Installs or upgrades pg-boss and creates or updates every declared queue, with the owner role. */
export async function provisionQueues(pool: Pool, queues: readonly EffectiveQueue[], logger: Logger): Promise<void> {
  const boss = new PgBoss({
    ...baseBossOptions(pool),
    migrate: true,
    supervise: false,
    schedule: false,
    bamIntervalSeconds: 10,
  });
  boss.on('error', (error) => logger.error('jobs.error', { error: errorSummary(error) }));
  await boss.start();
  try {
    await waitForIndexBuilds(() => boss.getBamStatus());
    for (const queue of queues) await provision(boss, queue);
  } finally {
    await boss.stop({ close: false, graceful: true, timeout: 30_000 });
  }
}

export interface MigrateSettings {
  readonly connection: ConnectionSettings;
  readonly series: readonly MigrationSeries[];
  readonly manifests: readonly ModuleManifest[];
  readonly memberGraceDays: number;
  readonly caseRetentionDays: number;
  readonly caseLinkDays: number;
  readonly messageLogRetentionDays: number;
  readonly logger: Logger;
}

/** The whole migrate step, in order: SQL migrations, settings, pg-boss, queues, rights of bot on the jobs schema. */
export async function migrate(settings: MigrateSettings): Promise<void> {
  const { connection, series, manifests, memberGraceDays, caseRetentionDays, caseLinkDays, logger } = settings;
  // Before anything is changed: an invalid manifest stops the step.
  const queues = collectQueues(manifests);
  const onError = (error: Error) => logger.error('database.error', { error: errorSummary(error) });
  const { messageLogRetentionDays } = settings;
  await withOwnerSession(connection, onError, async ({ client, pool }) => {
    const applied = await runMigrations(client, series);
    for (const { series: name, number } of applied) logger.info('migration.applied', { series: name, number });
    await setMemberGraceDays(client, memberGraceDays);
    await setCaseRetention(client, { retentionDays: caseRetentionDays, linkDays: caseLinkDays });
    await setMessageLogRetention(client, messageLogRetentionDays);
    await provisionQueues(pool, queues, logger);
    await grantJobsRights(client);
    logger.info('migrate.done', { applied: applied.length, queues: queues.length });
  });
}
