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

  // Synthetic values, from the ranges reserved for documentation.
  it.each([
    ['an IPv4 address after other characters', 'host-203.0.113.7'],
    ['an IPv4 address with a port', 'peer:198.51.100.4:8080'],
    ['an IPv4 address between dots', 'v.192.0.2.55.x'],
    ['a full IPv6 address', '2001:db8:0:0:0:0:0:1'],
    ['an IPv4 address inside IPv6', '::ffff:192.0.2.1'],
    ['a value with two colons', 'user:abc:def'],
  ])('redacts %s', (_, value) => {
    const { logger, lines } = capture();

    logger.info('thing.happened', { target: value });

    expect(lines[0]).not.toContain(value);
  });

  it.each([
    '2026-12-08T10:00:00.000Z',
    '2026-12-08T10:00:00+03:00',
    'job:123',
    '1.2.3',
    '999.999.999.999',
  ])('keeps %s', (value) => {
    const { logger, last } = capture();

    logger.info('thing.happened', { target: value });

    expect(last()['target']).toBe(value);
  });

  it('keeps the ids of messages while redacting messages', () => {
    const { logger, last } = capture();

    logger.info('thing.happened', { messageId: '123', message_id: '456', messageIds: ['7'], message: 'abc' });

    expect(last()).toMatchObject({ messageId: '123', message_id: '456', messageIds: ['7'], message: '[redacted]' });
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

  it('keeps the numeric code of a Discord error, and nothing else of it', () => {
    const { logger, lines, last } = capture();
    const url = 'https://discord.com/api/v10/interactions/1/abc123/callback';
    const error = Object.assign(new TypeError('Missing Permissions'), { code: 50013, status: 403, url });

    logger.error('interaction.failed', { error });

    expect(last()['error']).toEqual({ type: 'TypeError', code: '50013' });
    expect(lines[0]).not.toContain('abc123');
    expect(errorSummary({ code: 1.5 })).toEqual({ type: 'object', code: 'none' });
  });

  it('refuses free text as the event type', () => {
    const { logger, lines, last } = capture();

    logger.info('Member Someone joined');

    expect(last()['event']).toBe('log.invalid_event');
    expect(lines[0]).not.toContain('Someone');
  });
});
