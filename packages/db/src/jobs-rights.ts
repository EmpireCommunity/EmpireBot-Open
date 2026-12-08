import type { Client } from './connection.js';
import { BOT_ROLE } from './roles.js';

export const JOBS_SCHEMA = 'empirebot_jobs';

/**
 * The exact rights of bot in the jobs schema, set again after every install or upgrade of pg-boss
 * (docs/contracts/jobs.md, "pg-boss queues"). Sent as one query, so it is one transaction.
 */
export async function grantJobsRights(client: Client): Promise<void> {
  await client.query(`
    REVOKE ALL ON ALL TABLES IN SCHEMA ${JOBS_SCHEMA} FROM PUBLIC, ${BOT_ROLE};
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${JOBS_SCHEMA} FROM PUBLIC, ${BOT_ROLE};
    GRANT USAGE ON SCHEMA ${JOBS_SCHEMA} TO ${BOT_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${JOBS_SCHEMA} TO ${BOT_ROLE};
    -- The clock used by every statement, and the registration of the one internal queue of the scheduler.
    GRANT EXECUTE ON FUNCTION ${JOBS_SCHEMA}.job_now(), ${JOBS_SCHEMA}.create_queue(text, jsonb) TO ${BOT_ROLE};
  `);
}
