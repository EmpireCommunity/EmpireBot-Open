import { EventEmitter } from 'node:events';

import { DatabaseRejectedError, ElevatedRoleError, waitForDatabase } from '@empirecommunity/bot-db';
import { describe, expect, it, vi } from 'vitest';

import { ConfigError } from './config/error.js';
import { healthReport, startHealthServer } from './health.js';
import { exitCodeFor, guardProcess, runProcess } from './runtime.js';

function failingPool(code: string, failures: number) {
  let calls = 0;
  return {
    calls: () => calls,
    query: async () => {
      calls += 1;
      if (calls <= failures) throw Object.assign(new Error('refused'), { code });
      return { rows: [] };
    },
  };
}

function fakeClock() {
  let time = 0;
  return { now: () => time, sleep: async (ms: number) => void (time += ms) };
}

describe('waiting for the database', () => {
  it('retries until the database answers', async () => {
    const pool = failingPool('ECONNREFUSED', 3);

    await waitForDatabase(pool as never, fakeClock());

    expect(pool.calls()).toBe(4);
  });

  it('gives up after the time limit with the last error', async () => {
    const clock = fakeClock();

    await expect(waitForDatabase(failingPool('ECONNREFUSED', 1000) as never, clock)).rejects.toMatchObject({
      code: 'ECONNREFUSED',
    });
    expect(clock.now()).toBeLessThanOrEqual(60_000);
  });

  it('does not retry a refused password', async () => {
    const pool = failingPool('28P01', 1000);

    await expect(waitForDatabase(pool as never, fakeClock())).rejects.toBeInstanceOf(DatabaseRejectedError);
    expect(pool.calls()).toBe(1);
  });
});

describe('exit codes', () => {
  it('is 78 only for what a change of configuration can fix', () => {
    expect(exitCodeFor(new ConfigError('bot', []))).toBe(78);
    expect(exitCodeFor(new DatabaseRejectedError('28P01'))).toBe(78);
    expect(exitCodeFor(new ElevatedRoleError())).toBe(78);
    expect(exitCodeFor(new Error('anything else'))).toBe(1);
  });
});

describe('running a process', () => {
  /** Runs a failing process and gives back what it wrote and the exit code it set, restoring the real one. */
  async function failed(error: Error) {
    const lines: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const previous = process.exitCode;
    try {
      await runProcess('bot', () => Promise.reject(error), { write: (line: string) => void lines.push(line) });
      return { output: lines.join(''), exitCode: process.exitCode };
    } finally {
      process.exitCode = previous;
      stderr.mockRestore();
    }
  }

  const noisy = <T extends Error>(error: T): T =>
    Object.assign(error, {
      message: 'password synthetic-value for user someone at host db',
      stack: 'Error: synthetic-value\n    at somewhere',
    });

  it.each([
    ['a refused login', noisy(new DatabaseRejectedError('28P01')), 78, '28P01'],
    ['an elevated role', noisy(new ElevatedRoleError()), 78, 'elevated_role'],
    ['anything else', noisy(Object.assign(new Error(), { code: 'ECONNRESET' })), 1, 'ECONNRESET'],
  ])('ends after %s with its code and no value in the output', async (_, error, exitCode, code) => {
    const result = await failed(error);

    expect(result.exitCode).toBe(exitCode);
    expect(result.output).toContain('process.failed');
    expect(result.output).toContain(code);
    expect(result.output).not.toMatch(/synthetic-value|someone|somewhere/);
  });

  it('ends after a configuration error with 78 and the names of the keys', async () => {
    const result = await failed(new ConfigError('bot', [{ key: 'DATABASE_HOST', reason: 'is required' }]));

    expect(result).toMatchObject({ exitCode: 78 });
    expect(result.output).toContain('DATABASE_HOST: is required');
  });
});

describe('health', () => {
  it('reports names and booleans only, and treats a throwing or hanging check as failed', async () => {
    const report = await healthReport(
      {
        database: () => Promise.reject(new Error('password abc for host db')),
        gateway: () => new Promise<boolean>(() => undefined),
        other: () => true,
      },
      10,
    );

    expect(report).toEqual({ status: 'fail', checks: { database: false, gateway: false, other: true } });
  });

  it('answers 200 or 503 on /health and nothing elsewhere', async () => {
    let up = true;
    const server = await startHealthServer(0, { database: () => up });
    const url = `http://127.0.0.1:${server.port}`;
    try {
      expect((await fetch(`${url}/health`)).status).toBe(200);
      up = false;
      const failed = await fetch(`${url}/health`);
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ status: 'fail', checks: { database: false } });
      expect((await fetch(`${url}/config`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});

describe('what nobody caught', () => {
  // Node would print the whole object, and an error of Discord carries the interaction token in its URL.
  it.each(['unhandledRejection', 'uncaughtException'])('ends the process on %s with only class and code', (event) => {
    const source = new EventEmitter();
    const lines: string[] = [];
    const exit = vi.fn();
    guardProcess('bot', { source, exit, destination: { write: (line: string) => void lines.push(line) } });
    const url = 'https://discord.com/api/v10/interactions/1/synthetic-interaction-token/callback';

    source.emit(event, Object.assign(new Error('refused'), { code: 10062, url, requestBody: { content: 'private' } }));

    expect(exit).toHaveBeenCalledWith(1);
    expect(lines.join('')).toContain('10062');
    expect(lines.join('')).not.toMatch(/synthetic-interaction-token|private|refused/);
  });
});
