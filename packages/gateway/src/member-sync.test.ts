import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHUNK_TIMEOUT_MS, createMemberSync, REQUEST_GAP_MS, REQUEST_INTERVAL_MS } from './member-sync.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function start() {
  const request = vi.fn<(guildId: string, nonce: string) => void>();
  const complete = vi.fn();
  const failed = vi.fn();
  const sync = createMemberSync({ request, complete, failed });
  const answer = (guildId: string, index = 0, count = 1, nonce = request.mock.lastCall?.[1]) =>
    sync.chunk({
      guild_id: guildId,
      members: [{ userId: '1', joinedAt: null, roleIds: [] }],
      chunk_index: index,
      chunk_count: count,
      nonce,
    });
  const asked = () => request.mock.calls.map(([guildId]) => guildId);
  return { sync, request, complete, failed, answer, asked };
}

describe('member lists', () => {
  it('asks for one server at a time', () => {
    const test = start();
    test.sync.schedule('a');
    test.sync.schedule('b');
    expect(test.asked()).toEqual(['a']);

    test.answer('a');

    // Not at once: a connection takes only so many sends a minute.
    vi.advanceTimersByTime(REQUEST_GAP_MS - 1);
    expect(test.asked()).toEqual(['a']);
    vi.advanceTimersByTime(1);
    expect(test.asked()).toEqual(['a', 'b']);
    expect(test.complete).toHaveBeenCalledOnce();
  });

  it('waits longer each time while the list of a server cannot be saved', () => {
    const test = start();
    const askedAfter = (milliseconds: number) => {
      const before = test.asked().length;
      test.sync.schedule('a');
      vi.advanceTimersByTime(milliseconds - 1);
      expect(test.asked()).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(test.asked()).toHaveLength(before + 1);
    };
    test.sync.schedule('a');
    test.answer('a');
    askedAfter(REQUEST_INTERVAL_MS);
    test.answer('a');
    askedAfter(2 * REQUEST_INTERVAL_MS);
    test.answer('a');

    test.sync.saved('a');

    askedAfter(REQUEST_INTERVAL_MS);
  });

  it('gives up a list that stops arriving, and asks again after a growing wait', () => {
    const test = start();
    test.sync.schedule('a');
    test.answer('a', 0, 2);

    vi.advanceTimersByTime(CHUNK_TIMEOUT_MS);
    expect(test.failed).toHaveBeenCalledWith('a', 'timeout');
    vi.advanceTimersByTime(REQUEST_INTERVAL_MS);
    expect(test.asked()).toEqual(['a', 'a']);

    vi.advanceTimersByTime(CHUNK_TIMEOUT_MS + 2 * REQUEST_INTERVAL_MS - 1);
    expect(test.asked()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(test.asked()).toHaveLength(3);
    expect(test.complete).not.toHaveBeenCalled();
  });

  it('ignores the chunks of an earlier request and a chunk received twice', () => {
    const test = start();
    test.sync.schedule('a');
    const first = test.request.mock.lastCall?.[1];
    vi.advanceTimersByTime(CHUNK_TIMEOUT_MS + REQUEST_INTERVAL_MS);

    test.answer('a', 0, 1, first);
    test.answer('a', 0, 2);
    test.answer('a', 0, 2);
    expect(test.complete).not.toHaveBeenCalled();

    test.answer('a', 1, 2);
    expect(test.complete).toHaveBeenCalledOnce();
  });

  it('waits at least as long as Discord asks when it is rate limited', () => {
    const test = start();
    test.sync.schedule('a');

    test.sync.rateLimited('a', test.request.mock.lastCall?.[1], 90);

    vi.advanceTimersByTime(90_000 - 1);
    expect(test.asked()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(test.asked()).toHaveLength(2);
  });

  it('does not ask for the same server twice within the window of Discord', () => {
    const test = start();
    test.sync.schedule('a');
    test.answer('a');

    test.sync.schedule('a');
    vi.advanceTimersByTime(REQUEST_INTERVAL_MS - 1);
    expect(test.asked()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(test.asked()).toHaveLength(2);
  });

  it('asks again later when the request cannot be sent', () => {
    const test = start();
    test.request.mockImplementationOnce(() => {
      throw new Error('no connection');
    });

    test.sync.schedule('a');

    expect(test.failed).toHaveBeenCalledWith('a', 'not_sent');
    vi.advanceTimersByTime(REQUEST_INTERVAL_MS);
    expect(test.asked()).toEqual(['a', 'a']);
  });

  it('treats a list with nobody as a failure: the bot is in every list', () => {
    const test = start();
    test.sync.schedule('a');

    test.sync.chunk({ guild_id: 'a', members: [], chunk_index: 0, chunk_count: 1, nonce: test.request.mock.lastCall?.[1] });

    expect(test.failed).toHaveBeenCalledWith('a', 'empty');
    expect(test.complete).not.toHaveBeenCalled();
  });

  it('asks nothing after a cancel or a stop', () => {
    const test = start();
    test.sync.schedule('a');
    test.sync.schedule('b');
    test.sync.cancel('b');
    test.sync.stop();

    vi.advanceTimersByTime(10 * 60_000);
    test.sync.schedule('c');

    expect(test.asked()).toEqual(['a']);
    expect(test.failed).not.toHaveBeenCalled();
  });
});
