import type { DeniedAttempt } from '@empirecommunity/bot-contracts';

import { errorSummary, type Logger } from '../logger.js';

export const DENIAL_WINDOW_MS = 10 * 60 * 1000;
const SWEEP_MS = 60 * 1000;

interface Window {
  readonly attempt: DeniedAttempt;
  readonly until: number;
  repeats: number;
}

export interface DenialLog {
  record(attempt: DeniedAttempt): void;
  /** Writes the counts of the windows that ended. */
  sweep(): void;
  /** Writes every pending count and waits for the rows. */
  close(): Promise<void>;
}

/**
 * Refused sensitive attempts, limited per actor and capability: the first is written, those of the next 10 minutes are
 * counted, and one row with the count follows. Kept in memory: one bot instance, and a restart forgets the counts.
 * Writing never delays or changes the refusal.
 */
export function createDenialLog(options: {
  readonly write: (attempt: DeniedAttempt) => Promise<void>;
  readonly now: () => Date;
  readonly logger: Logger;
}): DenialLog {
  const { write, now, logger } = options;
  const windows = new Map<string, Window>();
  const writing = new Set<Promise<void>>();

  const send = (attempt: DeniedAttempt): void => {
    const row: Promise<void> = write(attempt)
      .catch((error: unknown) => {
        logger.error('audit.denial_not_written', { guildId: attempt.guildId, ...errorSummary(error) });
      })
      .finally(() => writing.delete(row));
    writing.add(row);
  };
  const end = (key: string, { attempt, repeats }: Window): void => {
    windows.delete(key);
    // The count is of the actor and the capability: the attempts may have named different targets.
    const { guildId, actorKind, actorId, capability, reason } = attempt;
    if (repeats > 0) send({ guildId, actorKind, actorId, capability, reason, target: null, repeats });
  };
  const sweep = (): void => {
    const time = now().getTime();
    for (const [key, window] of windows) {
      if (window.until <= time) end(key, window);
    }
  };
  const timer = setInterval(sweep, SWEEP_MS);
  timer.unref();

  return {
    record(attempt) {
      sweep();
      const key = JSON.stringify([attempt.guildId, attempt.actorKind, attempt.actorId, attempt.capability]);
      const window = windows.get(key);
      if (window) {
        window.repeats += 1;
        return;
      }
      windows.set(key, { attempt, until: now().getTime() + DENIAL_WINDOW_MS, repeats: 0 });
      send(attempt);
    },
    sweep,
    async close() {
      clearInterval(timer);
      for (const [key, window] of windows) end(key, window);
      await Promise.all(writing);
    },
  };
}
