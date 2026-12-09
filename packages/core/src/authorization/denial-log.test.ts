import type { DeniedAttempt } from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { createLogger } from '../logger.js';
import { createDenialLog, DENIAL_WINDOW_MS } from './denial-log.js';

const attempt: DeniedAttempt = {
  guildId: '1',
  actorKind: 'member',
  actorId: '2',
  capability: 'core.permissions.manage',
  target: { kind: 'member', id: '3' },
  roleId: '4',
  reason: 'denied',
};

function start(write?: (row: DeniedAttempt) => Promise<void>) {
  const rows: DeniedAttempt[] = [];
  const lines: string[] = [];
  let time = Date.parse('2026-12-09T12:00:00Z');
  const log = createDenialLog({
    write: write ?? (async (row) => void rows.push(row)),
    now: () => new Date(time),
    logger: createLogger('test', 'debug', { write: (line: string) => void lines.push(line) }),
  });
  const pass = (milliseconds: number) => {
    time += milliseconds;
    log.sweep();
  };
  return { log, rows, lines, pass };
}

describe('the limit on refused sensitive attempts', () => {
  it('writes the first, counts the repeats and writes one row with the count when the window ends', async () => {
    const test = start();

    test.log.record(attempt);
    test.log.record({ ...attempt, target: { kind: 'member', id: '9' } });
    test.log.record(attempt);
    test.pass(DENIAL_WINDOW_MS - 1);
    expect(test.rows).toEqual([attempt]);

    test.pass(1);
    const { guildId, actorKind, actorId, capability, reason } = attempt;
    expect(test.rows.slice(1)).toEqual([
      { guildId, actorKind, actorId, capability, reason, target: null, repeats: 2 },
    ]);

    test.log.record(attempt);
    expect(test.rows).toHaveLength(3);
    await test.log.close();
    // A window without repeats adds no count.
    expect(test.rows).toHaveLength(3);
  });

  it('limits each actor and capability on its own', async () => {
    const test = start();

    test.log.record(attempt);
    test.log.record({ ...attempt, actorId: '5' });
    test.log.record({ ...attempt, capability: 'core.members.block' });
    test.log.record({ ...attempt, guildId: '6' });

    expect(test.rows).toHaveLength(4);
    await test.log.close();
  });

  it('writes the pending counts when it closes', async () => {
    const test = start();
    test.log.record(attempt);
    test.log.record(attempt);

    await test.log.close();

    expect(test.rows[1]).toMatchObject({ repeats: 1 });
  });

  it('logs a row it cannot write, without failing the refusal', async () => {
    const test = start(async () => {
      throw Object.assign(new Error('no database'), { code: '57P01' });
    });

    expect(() => test.log.record(attempt)).not.toThrow();
    await test.log.close();

    expect(test.lines.join('')).toContain('audit.denial_not_written');
  });
});
