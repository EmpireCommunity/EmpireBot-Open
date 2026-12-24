import type { DataService } from '@empirecommunity/bot-core';
import type { Jobs } from '@empirecommunity/bot-core/queues';

// Once a day, at an hour with little traffic (UTC).
export const PURGE_CRON = '23 3 * * *';

/** The jobs of members' data: confirmed deletions, the daily purge, and what was left waiting. */
export async function startDataJobs(
  jobs: Pick<Jobs, 'work' | 'schedule'>,
  data: Pick<DataService, 'runErase' | 'purge' | 'resumeErases'>,
): Promise<void> {
  await jobs.work('core.erase', (job) => data.runErase(String(job.data['requestId'])));
  await jobs.work('core.purge', (job) => data.purge(job.signal));
  await jobs.schedule('core.purge', PURGE_CRON, {});
  // A confirmation whose job was lost with the process runs now.
  await data.resumeErases();
}
