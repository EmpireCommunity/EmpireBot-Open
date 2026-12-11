import { describe, expect, it } from 'vitest';

import { createLimit } from './limit.js';

describe('the limit on work at once', () => {
  it('starts no more than allowed, and gives the place of a failed one to the next', async () => {
    const limit = createLimit(2);
    const started: number[] = [];
    const ends: { resolve: () => void; reject: (error: Error) => void }[] = [];
    const work = (id: number) =>
      limit(
        () =>
          new Promise<void>((resolve, reject) => {
            started.push(id);
            ends.push({ resolve, reject });
          }),
      );
    const all = Promise.allSettled([work(1), work(2), work(3), work(4)]);
    await Promise.resolve();
    expect(started).toEqual([1, 2]);

    ends[0]?.reject(new Error('failed'));
    await expect.poll(() => started).toEqual([1, 2, 3]);
    ends[1]?.resolve();
    await expect.poll(() => started).toEqual([1, 2, 3, 4]);
    ends[2]?.resolve();
    ends[3]?.resolve();

    expect((await all).map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
  });
});
