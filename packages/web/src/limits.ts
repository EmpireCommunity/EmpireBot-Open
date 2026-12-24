/** The limits of the page, kept in memory: one instance, and a restart forgets them (docs/contracts/panel.md). */

const MINUTE = 60_000;
const MAX_REMEMBERED = 10_000;

// At most `limit` in any window of `length`. Keys are remembered up to a number, the longest untouched dropped first.
function createWindow(limit: number, length: number) {
  const hits = new Map<string, number[]>();
  const recent = (key: string, now: number) => (hits.get(key) ?? []).filter((at) => at > now - length);
  return {
    /** Milliseconds to wait, or 0 when one more fits. */
    wait(key: string, now: number): number {
      const made = recent(key, now);
      return made.length < limit ? 0 : (made[0] ?? now) + length - now;
    },
    add(key: string, now: number): void {
      const made = [...recent(key, now), now];
      hits.delete(key);
      hits.set(key, made);
      for (const oldest of hits.keys()) {
        if (hits.size <= MAX_REMEMBERED) break;
        hits.delete(oldest);
      }
    },
  };
}

type SlidingWindow = ReturnType<typeof createWindow>;

// Counted in all of them or, over any, in none.
function takeAll(windows: readonly (readonly [SlidingWindow, string])[], now: number): number {
  const wait = Math.max(0, ...windows.map(([window, key]) => window.wait(key, now)));
  if (wait === 0) for (const [window, key] of windows) window.add(key, now);
  return Math.ceil(wait / 1000);
}

export interface Client {
  readonly client: string;
  /** The /48 of an IPv6 client. */
  readonly site?: string;
}

const MAX_EXCHANGES_AT_ONCE = 20;

/** Each `take` answers the seconds to wait, and counts the attempt only when that is 0. */
export function createLimits() {
  const login = createWindow(10, 5 * MINUTE);
  const pages = createWindow(60, MINUTE);
  const exchanges = createWindow(5, 5 * MINUTE);
  const siteExchanges = createWindow(20, 5 * MINUTE);
  const allExchanges = createWindow(300, MINUTE);
  let running = 0;
  return {
    login: ({ client }: Client, now: number) => takeAll([[login, client]], now),
    page: ({ client }: Client, now: number) => takeAll([[pages, client]], now),
    /** A code exchange: on 0, `done` is to be called when it ends. */
    exchange({ client, site }: Client, now: number): number {
      if (running >= MAX_EXCHANGES_AT_ONCE) return 1;
      const windows: [SlidingWindow, string][] = [
        [exchanges, client],
        [allExchanges, ''],
      ];
      if (site !== undefined) windows.push([siteExchanges, site]);
      const wait = takeAll(windows, now);
      if (wait === 0) running += 1;
      return wait;
    },
    done(): void {
      running -= 1;
    },
  };
}

/** After a 429 from Discord nothing but a revocation is sent until it says, or for 60 s when it says nothing. */
export function createPause() {
  let until = 0;
  return {
    start(retryAfterSeconds: number | undefined, now: number): void {
      until = Math.max(until, now + (retryAfterSeconds ?? 60) * 1000);
    },
    /** Seconds left, or 0. */
    left: (now: number): number => Math.max(0, Math.ceil((until - now) / 1000)),
  };
}
