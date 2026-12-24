import { describe, expect, it } from 'vitest';

import { createTurns } from './turns.js';

describe('a bounded number of places', () => {
  it('lets the next in only when one is given back', async () => {
    const turn = createTurns(2);
    const first = await turn();
    await turn();
    let third = false;
    const waiting = turn().then(() => (third = true));
    await new Promise(setImmediate);
    expect(third).toBe(false);

    first();
    await waiting;

    expect(third).toBe(true);
  });
});
