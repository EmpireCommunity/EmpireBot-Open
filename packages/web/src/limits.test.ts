import { describe, expect, it } from 'vitest';

import { createLimits, createPause } from './limits.js';

const MINUTE = 60_000;
const one = { client: '203.0.113.7' };
const two = { client: '203.0.113.8' };
const times = <T>(count: number, make: (at: number) => T) => Array.from({ length: count }, (_, at) => make(at));

describe('the limits of the page', () => {
  it.each([
    ['login', 10, 5 * MINUTE],
    ['page', 60, MINUTE],
  ] as const)('of %s let %i through in their window, of each client', (name, limit, window) => {
    const limits = createLimits();
    const take = limits[name];

    expect(times(limit, () => take(one, 0))).toEqual(times(limit, () => 0));
    expect(take(one, 1000)).toBe((window - 1000) / 1000);
    expect(take(two, 1000)).toBe(0);
    // The refused one did not count.
    expect(take(one, window)).toBe(0);
  });

  it('of exchanges stop one client at 5 and leave the others', () => {
    const limits = createLimits();
    const exchange = (client: typeof one) => {
      const wait = limits.exchange(client, 0);
      if (wait === 0) limits.done();
      return wait;
    };

    expect(times(6, () => exchange(one))).toEqual([0, 0, 0, 0, 0, 300]);
    expect(exchange(two)).toBe(0);
  });

  it('of exchanges stop the /64s of one /48 at 20 and leave another', () => {
    const limits = createLimits();
    const exchange = (site: string, subnet: number) => {
      const wait = limits.exchange({ client: `${site}:${subnet}`, site }, 0);
      if (wait === 0) limits.done();
      return wait;
    };

    expect(times(20, (at) => exchange('2001:db8:1', at))).toEqual(times(20, () => 0));
    expect(exchange('2001:db8:1', 99)).toBe(300);
    expect(exchange('2001:db8:2', 0)).toBe(0);
  });

  it('of exchanges stop everybody at 300 in a minute', () => {
    const limits = createLimits();
    const exchange = (at: number, now: number) => {
      const wait = limits.exchange({ client: String(at) }, now);
      if (wait === 0) limits.done();
      return wait;
    };

    expect(times(300, (at) => exchange(at, 0))).toEqual(times(300, () => 0));
    expect(exchange(300, 1000)).toBe(59);
    expect(exchange(300, MINUTE)).toBe(0);
  });

  it('of exchanges let 20 run at once', () => {
    const limits = createLimits();
    const start = (at: number) => limits.exchange({ client: String(at) }, 0);

    expect(times(20, start)).toEqual(times(20, () => 0));
    expect(start(20)).toBe(1);
    limits.done();
    expect(start(20)).toBe(0);
  });

  it('forget the longest untouched client past 10 000', () => {
    const limits = createLimits();
    times(10, () => limits.login(one, 0));
    times(10_000, (at) => limits.login({ client: String(at) }, 0));

    expect(limits.login(one, 0)).toBe(0);
  });

  it('pause the calls to Discord for what it says, or 60 s', () => {
    const pause = createPause();
    expect(pause.left(0)).toBe(0);

    pause.start(undefined, 0);
    expect(pause.left(1000)).toBe(59);
    expect(pause.left(MINUTE)).toBe(0);

    pause.start(120, 0);
    pause.start(1, 0);
    expect(pause.left(0)).toBe(120);
  });
});
