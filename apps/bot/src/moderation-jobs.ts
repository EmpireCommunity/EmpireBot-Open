import { errorSummary, type Logger } from '@empirecommunity/bot-core';
import type { Jobs } from '@empirecommunity/bot-core/queues';
import { type ModerationService, PENDING_GRACE_MS } from '@empirecommunity/bot-domain';

export const RECOVER_CRON = '*/5 * * * *';
export const EXPIRE_CRON = '*/5 * * * *';
// Once a day, at an hour with little traffic (UTC).
export const RECONCILE_CRON = '41 3 * * *';
const CONNECTED_POLL_MS = 1000;

/** Recovery of old pending cases, expiry of temporary bans and reconciliation (docs/contracts/moderation.md). */
export async function startModerationJobs(
  jobs: Pick<Jobs, 'work' | 'schedule'>,
  moderation: Pick<ModerationService, 'recover' | 'reconcile' | 'expire'>,
): Promise<void> {
  await jobs.work('moderation.recover', () => moderation.recover(PENDING_GRACE_MS));
  await jobs.schedule('moderation.recover', RECOVER_CRON, {});
  // The job holds nothing: the case rows are the schedule.
  // Telling staff is not waited for: the queue would not take the next run until it ended.
  await jobs.work('moderation.expire', async ({ signal }) => {
    await moderation.expire(signal);
  });
  await jobs.schedule('moderation.expire', EXPIRE_CRON, {});
  await jobs.work('moderation.reconcile', () => moderation.reconcile());
  await jobs.schedule('moderation.reconcile', RECONCILE_CRON, {});
}

/**
 * Once, as soon as Discord can be read: every case the process before this one left pending, however young. Those made
 * since this call are left to their own requests. Returns how to give up.
 */
export function recoverOnceConnected(options: {
  readonly moderation: Pick<ModerationService, 'recover'>;
  readonly isConnected: () => boolean;
  readonly logger: Logger;
  readonly now?: () => number;
}): () => void {
  const { moderation, isConnected, logger, now = () => performance.now() } = options;
  const startedAt = now();
  const timer = setInterval(() => {
    if (!isConnected()) return;
    clearInterval(timer);
    moderation
      .recover(now() - startedAt)
      .catch((error: unknown) => logger.error('moderation.recovery_failed', errorSummary(error)));
  }, CONNECTED_POLL_MS).unref();
  return () => clearInterval(timer);
}
