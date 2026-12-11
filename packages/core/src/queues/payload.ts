import { MAX_JOB_RETENTION_SECONDS } from '@empirecommunity/bot-contracts';
import { z } from 'zod';

import { looksLikeAddress } from '../address.js';

/** An id, a code or an ISO time: no spaces, no punctuation of prose, short. */
const OPAQUE = /^[A-Za-z0-9_.:+-]{1,64}$/;
const isOpaque = (value: string) => OPAQUE.test(value) && !looksLikeAddress(value);
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_DEPTH = 4;
const MAX_BYTES = 8 * 1024;

export type JobData = Readonly<Record<string, unknown>>;

export class JobDataError extends Error {
  readonly code = 'invalid_job_data';

  constructor(problem: string) {
    super(`job refused: ${problem}`);
    this.name = 'JobDataError';
  }
}

function isAllowed(value: unknown, depth: number): boolean {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return isOpaque(value);
  if (typeof value !== 'object' || depth >= MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.every((item) => isAllowed(item, depth + 1));
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.entries(value).every(([key, item]) => FIELD_NAME.test(key) && isAllowed(item, depth + 1));
}

/** Job and schedule data carry ids, codes, numbers and times only (docs/contracts/jobs.md, "Content"). */
export function assertJobData(data: unknown): asserts data is JobData {
  const isRecord = typeof data === 'object' && data !== null && !Array.isArray(data);
  if (!isRecord || !isAllowed(data, 0)) throw new JobDataError('data may hold only ids, codes, numbers and times');
  if (JSON.stringify(data).length > MAX_BYTES) throw new JobDataError('data is too large');
}

const retention = z.number().int().min(1).max(MAX_JOB_RETENTION_SECONDS);
const key = z.string().refine(isOpaque);

const common = {
  retryLimit: z.number().int().min(0).max(100).optional(),
  retryDelay: z.number().int().min(0).max(86_400).optional(),
  retryBackoff: z.boolean().optional(),
  expireInSeconds: z.number().int().min(2).max(86_400).optional(),
  retentionSeconds: retention.optional(),
  deleteAfterSeconds: retention.optional(),
  singletonKey: key.optional(),
};

const sendSchema = z.strictObject({
  ...common,
  // A moment, or seconds from now.
  startAfter: z.union([z.date(), z.number().int().min(0)]).optional(),
});

const scheduleSchema = z.strictObject({
  ...common,
  tz: z
    .string()
    .regex(/^[A-Za-z0-9_+/-]{1,64}$/)
    .optional(),
  key: key.optional(),
});

const CRON = /^[0-9*/, -]{1,64}$/;

export type SendOptions = z.input<typeof sendSchema>;
export type ScheduleOptions = z.input<typeof scheduleSchema>;

/** An object without the keys left undefined: pg-boss reads the presence of an option, not only its value. */
type Defined<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

function parse<T extends object>(schema: z.ZodType<T>, options: unknown): Defined<T> {
  const parsed = schema.safeParse(options);
  if (parsed.success) {
    return Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) as Defined<T>;
  }
  const keys = parsed.error.issues.map((issue) => issue.path.join('.') || issue.code).join(', ');
  throw new JobDataError(`option outside the limits: ${keys}`);
}

/** Options given when a job is sent obey the same retention limits as those of a queue. */
export function parseSendOptions(options: unknown) {
  return parse(sendSchema, options);
}

export function parseScheduleOptions(cron: string, options: unknown) {
  if (!CRON.test(cron)) throw new JobDataError('only numeric cron expressions are accepted');
  return parse(scheduleSchema, options);
}
