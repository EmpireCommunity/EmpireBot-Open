import { NO_MEMBER_DATA } from '@empirecommunity/bot-contracts';
import { describe, expect, it, vi } from 'vitest';

import { collectQueues, ManifestError } from './declarations.js';
import { JobFailure, runJob } from './jobs.js';
import { waitForIndexBuilds } from './migrate.js';
import { assertJobData, JobDataError, parseScheduleOptions, parseSendOptions } from './payload.js';

const WEEK = 604_800;

describe('the origins of system actors', () => {
  it.each([
    ['an origin of another module', { 'other.expiry': ['moderation.ban'] }],
    ['a capability the module does not declare', { 'moderation.expiry': ['moderation.kick'] }],
  ])('refuse %s', (_, systemOrigins) => {
    const capabilities = [{ key: 'moderation.ban', sensitive: true }];
    const manifest = { id: 'moderation', data: NO_MEMBER_DATA, capabilities, systemOrigins };

    expect(() => collectQueues([manifest])).toThrow(ManifestError);
    expect(() => collectQueues([{ ...manifest, systemOrigins: { 'moderation.expiry': ['moderation.ban'] } }])).not.toThrow();
  });
});

describe('a rule of one module with a capability of another', () => {
  const rule = { id: 'lab', data: NO_MEMBER_DATA, systemOrigins: { 'lab.flood': ['moderation.ban'] } };
  const moderation = { id: 'moderation', data: NO_MEMBER_DATA, capabilities: [{ key: 'moderation.ban', sensitive: true }] };

  it('boots only with the other module installed', () => {
    expect(() => collectQueues([rule, moderation])).not.toThrow();
    expect(() => collectQueues([rule])).toThrow('moderation.ban is used by a rule but no module declares it');
  });
});

describe('declared queues', () => {
  it('writes out every option, with 7 days of retention, and puts dead letter queues first', () => {
    const queues = collectQueues([
      {
        id: 'moderation', data: NO_MEMBER_DATA,
        queues: [{ name: 'moderation.expire', options: { deadLetter: 'moderation.dead' } }, { name: 'moderation.dead' }],
      },
    ]);

    expect(queues.map(({ name }) => name)).toEqual(['moderation.dead', 'moderation.expire']);
    expect(queues[0]).toMatchObject({
      policy: 'standard',
      options: { retentionSeconds: WEEK, deleteAfterSeconds: WEEK, deadLetter: null },
    });
  });

  it.each([
    ['retention above 7 days', { retentionSeconds: WEEK + 1 }],
    ['deletion above 7 days', { deleteAfterSeconds: WEEK + 1 }],
    ['deletion switched off', { deleteAfterSeconds: 0 }],
    ['partitioning', { partition: true }],
    ['a dead letter queue of another module', { deadLetter: 'other.dead' }],
    ['itself as dead letter queue', { deadLetter: 'sample.work' }],
  ])('stops on %s', (_, options) => {
    const manifest = { id: 'sample', data: NO_MEMBER_DATA, queues: [{ name: 'sample.work', options: options as object }] };

    expect(() => collectQueues([manifest])).toThrow(ManifestError);
  });

  it.each([
    ['a queue of another namespace', [{ id: 'sample', data: NO_MEMBER_DATA, queues: [{ name: 'other.work' }] }]],
    ['a module id used twice', [{ id: 'sample', data: NO_MEMBER_DATA }, { id: 'sample', data: NO_MEMBER_DATA }]],
    [
      'a cycle of dead letter queues',
      [
        {
          id: 'a', data: NO_MEMBER_DATA,
          queues: [
            { name: 'a.one', options: { deadLetter: 'a.two' } },
            { name: 'a.two', options: { deadLetter: 'a.one' } },
          ],
        },
      ],
    ],
  ])('stops on %s', (_, manifests) => {
    expect(() => collectQueues(manifests)).toThrow(ManifestError);
  });
});

describe('a refused manifest', () => {
  const refusal = (queues: object[]) => {
    try {
      collectQueues([{ id: 'sample', data: NO_MEMBER_DATA, queues: queues as never }]);
    } catch (error) {
      return error as ManifestError;
    }
    throw new Error('expected a manifest error');
  };

  it.each([
    ['a value out of range', { retentionSeconds: WEEK + 1 }, 'retentionSeconds'],
    ['an unknown option', { partition: true }, 'partition'],
  ])('names the queue and the option for %s', (_, options, option) => {
    const error = refusal([{ name: 'sample.work', options }]);

    expect(error.context).toEqual({ moduleId: 'sample', queue: 'sample.work', option });
    expect(error.message).toContain('sample.work');
    expect(error.message).toContain(option);
  });

  it('names the queue alone when the problem is not one of its options', () => {
    const error = refusal([{ name: 'sample.fine' }, { name: 'other.work' }]);

    expect(error.context).toEqual({ moduleId: 'sample', queue: 'other.work' });
  });
});

describe('job data and options', () => {
  it('accepts ids, codes, numbers and times', () => {
    const data = { guildId: '123456789012345678', code: 'ban_expired', at: '2026-12-08T10:00:00.000Z', list: [1, null] };

    expect(() => assertJobData(data)).not.toThrow();
  });

  it.each([
    ['free text', { note: 'please unban me' }],
    ['text deeper down', { a: [{ b: 'two words' }] }],
    ['an e-mail address', { to: 'someone@example.org' }],
    ['an IPv4 address', { from: '203.0.113.7' }],
    ['an IPv4 address inside a code', { list: ['host-203.0.113.7:443'] }],
    ['an IPv6 address', { from: '2001:db8::1' }],
    ['a class instance', { at: new Date() }],
    ['a bare string', 'abc'],
    ['too much', { list: Array.from({ length: 2000 }, () => '123456789012345678') }],
  ])('refuses %s', (_, data) => {
    expect(() => assertJobData(data)).toThrow(JobDataError);
  });

  it('applies the retention limits to what is given when sending or scheduling', () => {
    expect(() => parseSendOptions({ retentionSeconds: WEEK + 1 })).toThrow(JobDataError);
    expect(() => parseSendOptions({ deleteAfterSeconds: 0 })).toThrow(JobDataError);
    expect(() => parseSendOptions({ deadLetter: 'x.y' })).toThrow(JobDataError);
    expect(() => parseScheduleOptions('0 * * * *', { retentionSeconds: WEEK + 1 })).toThrow(JobDataError);
    expect(() => parseScheduleOptions('every day at noon', {})).toThrow(JobDataError);
    expect(() => parseSendOptions({ singletonKey: '203.0.113.7' })).toThrow(JobDataError);
    expect(() => parseScheduleOptions('0 * * * *', { key: '2001:db8::1' })).toThrow(JobDataError);
    expect(parseSendOptions({ startAfter: 60 })).toEqual({ startAfter: 60 });
  });
});

describe('running a job', () => {
  const job = { id: 'job-1', data: { guildId: '1' }, signal: new AbortController().signal, expireInSeconds: 60 };

  it.each([
    ['an error', () => Promise.reject(new Error('could not ban Someone')), 'handler_failed'],
    ['a JobFailure', () => Promise.reject(new JobFailure('missing_permission')), 'missing_permission'],
    ['a database error', () => Promise.reject(Object.assign(new Error('row 42'), { code: '23505' })), '23505'],
    ['a Discord error', () => Promise.reject(Object.assign(new Error('Unknown Member'), { code: 10007 })), '10007'],
  ])('keeps only a code from %s', async (_, handler, code) => {
    const onFailure = vi.fn();

    await expect(runJob(job, handler, onFailure)).rejects.toEqual({ code });
    expect(onFailure).toHaveBeenCalledWith(code);
  });

  it('refuses data that holds text before the handler sees it', async () => {
    const handler = vi.fn();

    await expect(runJob({ ...job, data: { note: 'two words' } }, handler, vi.fn())).rejects.toEqual({
      code: 'invalid_job_data',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('fails a handler that runs out of time with a code, and aborts its signal', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const running = runJob(
        { ...job, expireInSeconds: 10 },
        ({ signal }) => new Promise(() => signal.addEventListener('abort', () => (aborted = true))),
        vi.fn(),
      );
      const outcome = expect(running).rejects.toEqual({ code: 'job_timeout' });

      await vi.advanceTimersByTimeAsync(9000);

      await outcome;
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('background index builds', () => {
  const clock = () => {
    let time = 0;
    return { now: () => time, sleep: async (ms: number) => void (time += ms) };
  };

  it('waits until every build is completed', async () => {
    const answers = [[{ status: 'pending', count: 1 }], [{ status: 'completed', count: 1 }]];

    await waitForIndexBuilds(async () => answers.shift() ?? [], clock());

    expect(answers).toEqual([]);
  });

  it('fails the step when a build never completes', async () => {
    await expect(waitForIndexBuilds(async () => [{ status: 'failed', count: 2 }], clock())).rejects.toMatchObject({
      code: 'index_build_unfinished',
    });
  });
});
