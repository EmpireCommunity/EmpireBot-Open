import { describe, expect, it } from 'vitest';

import { createLogger, errorSummary } from './logger.js';
import { Secret } from './secret.js';

function capture() {
  const lines: string[] = [];
  const logger = createLogger('bot', 'debug', { write: (line: string) => void lines.push(line) });
  return { logger, lines, last: () => JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown> };
}

describe('logger', () => {
  it('keeps opaque ids, codes, numbers and times', () => {
    const { logger, last } = capture();

    logger.info('job.failed', { guildId: '123456789012345678', code: '23505', attempts: 2, queue: 'core.expire' });

    expect(last()).toMatchObject({
      event: 'job.failed',
      process: 'bot',
      guildId: '123456789012345678',
      code: '23505',
      attempts: 2,
      queue: 'core.expire',
    });
  });

  it('redacts secrets and personal data by key, at any depth', () => {
    const { logger, lines } = capture();
    const sensitive = {
      token: 'abc',
      clientSecret: 'abc',
      password: 'abc',
      sessionId: 'abc',
      username: 'abc',
      displayName: 'abc',
      email: 'abc',
      ip: 'abc',
      content: 'abc',
      reason: 'abc',
    };

    logger.warn('member.updated', { ...sensitive, nested: { list: [sensitive] } });

    expect(lines[0]).not.toContain('abc');
  });

  it.each([
    ['free text', 'someone said hello'],
    ['an e-mail address', 'someone@example.org'],
    ['an IP address', '203.0.113.7'],
    ['an IPv6 address', '2001:db8::1'],
    ['a connection string', 'postgres://user:pw@host/db'],
    ['something shaped like a long token', `${'A'.repeat(30)}.${'b'.repeat(6)}.${'c'.repeat(38)}`],
  ])('redacts %s under an innocent key', (_, value) => {
    const { logger, lines } = capture();

    logger.info('thing.happened', { target: value, list: [value] });

    expect(lines[0]).not.toContain(value);
  });

  it('redacts wrapped secrets, class instances and byte buffers', () => {
    const { logger, lines } = capture();

    logger.info('thing.happened', { a: new Secret('abc123'), b: Buffer.from('abc123'), c: new Map([['x', 'abc123']]) });

    expect(lines[0]).not.toContain('abc123');
    expect(lines[0]).not.toContain(Buffer.from('abc123').toString('base64'));
  });

  it('reduces an error to its class and code', () => {
    const { logger, lines, last } = capture();
    const error = Object.assign(new TypeError('Key (user_id)=(42) already exists'), { code: '23505', detail: 'row' });

    logger.error('database.error', { error });

    expect(last()['error']).toEqual({ type: 'TypeError', code: '23505' });
    expect(lines[0]).not.toContain('already exists');
    expect(errorSummary('a string thrown with words in it')).toEqual({ type: 'string', code: 'none' });
  });

  it('refuses free text as the event type', () => {
    const { logger, lines, last } = capture();

    logger.info('Member Someone joined');

    expect(last()['event']).toBe('log.invalid_event');
    expect(lines[0]).not.toContain('Someone');
  });
});
