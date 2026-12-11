/** Runs at most `most` pieces of work at once; the others wait their turn, in order. */
export function createLimit(most: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running < most) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      // The place passes to the next one, if any.
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}
