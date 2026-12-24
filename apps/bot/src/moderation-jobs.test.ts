import { createLogger } from '@empirecommunity/bot-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RECONCILE_CRON, RECOVER_CRON, recoverOnceConnected, startModerationJobs } from './moderation-jobs.js';

const logger = createLogger('test', 'info', { write: () => undefined });

afterEach(() => vi.useRealTimers());

describe('the jobs of moderation', () => {
  it('recover what is over 2 minutes old every 5 minutes, and reconcile once a day', async () => {
    const moderation = { recover: vi.fn(async () => undefined), reconcile: vi.fn(async () => undefined) };
    const handlers = new Map<string, () => Promise<unknown>>();
    const jobs = {
      work: vi.fn(async (queue: string, handler: (job: never) => Promise<unknown>) => {
        handlers.set(queue, () => handler(undefined as never));
      }),
      schedule: vi.fn(async () => undefined),
    };

    await startModerationJobs(jobs as never, moderation);
    await handlers.get('moderation.recover')?.();
    await handlers.get('moderation.reconcile')?.();

    expect(moderation.recover).toHaveBeenCalledWith(120_000);
    expect(moderation.reconcile).toHaveBeenCalledOnce();
    expect(jobs.schedule.mock.calls).toEqual([
      ['moderation.recover', RECOVER_CRON, {}],
      ['moderation.reconcile', RECONCILE_CRON, {}],
    ]);
  });

  it('recovers once at start, as soon as Discord can be read, and only what was there before', async () => {
    vi.useFakeTimers();
    const moderation = { recover: vi.fn(async () => undefined) };
    let connected = false;
    let time = 0;
    recoverOnceConnected({ moderation, isConnected: () => connected, logger, now: () => time });

    await vi.advanceTimersByTimeAsync(3000);
    expect(moderation.recover).not.toHaveBeenCalled();
    connected = true;
    time = 10_000;
    await vi.advanceTimersByTimeAsync(3000);

    expect(moderation.recover.mock.calls).toEqual([[10_000]]);
  });
});
