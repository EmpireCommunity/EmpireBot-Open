import type { Jobs } from '@empirecommunity/bot-core/queues';
import { describe, expect, it, vi } from 'vitest';

import { PURGE_CRON, startDataJobs } from './data-jobs.js';

describe('the data jobs of the bot', () => {
  it('work deletions and the purge, schedule it, and resume what was left waiting', async () => {
    const handlers = new Map<string, Parameters<Jobs['work']>[1]>();
    const work = vi.fn(async (queue: string, handler: Parameters<Jobs['work']>[1]) => {
      handlers.set(queue, handler);
    });
    const schedule = vi.fn(async () => undefined);
    const data = {
      runErase: vi.fn(async () => undefined),
      purge: vi.fn(async () => undefined),
      resumeErases: vi.fn(async () => undefined),
    };

    await startDataJobs({ work: work as unknown as Jobs['work'], schedule }, data);

    expect([...handlers.keys()]).toEqual(['core.erase', 'core.purge']);
    expect(schedule).toHaveBeenCalledWith('core.purge', PURGE_CRON, {});
    expect(data.resumeErases).toHaveBeenCalledOnce();
    await handlers.get('core.erase')?.({ data: { requestId: 'abc' } } as never);
    const { signal } = new AbortController();
    await handlers.get('core.purge')?.({ data: {}, signal } as never);
    expect(data.runErase).toHaveBeenCalledWith('abc');
    expect(data.purge).toHaveBeenCalledExactlyOnceWith(signal);
  });
});
