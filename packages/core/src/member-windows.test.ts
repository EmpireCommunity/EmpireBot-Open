import { describe, expect, it } from 'vitest';

import { createMemberWindows, MEMBER_WINDOW_LIMITS } from './member-windows.js';

const small = { entriesPerMember: 3, members: 5, membersPerServer: 3 };

describe('member windows', () => {
  it('keeps the latest entries of a member', () => {
    const windows = createMemberWindows<number>(small);
    for (const entry of [1, 2, 3]) windows.add('a', 'u', entry);

    expect(windows.add('a', 'u', 4)).toEqual([2, 3, 4]);
  });

  it('forgets the least recently seen member of the server that is full, and leaves the others', () => {
    const windows = createMemberWindows<number>(small);
    windows.add('b', 'other', 1);
    for (const user of ['u1', 'u2', 'u3']) windows.add('a', user, 1);
    windows.add('a', 'u1', 2);

    // u2 is now the oldest of its server.
    windows.add('a', 'u4', 1);

    expect(windows.add('a', 'u1', 3)).toEqual([1, 2, 3]);
    expect(windows.add('a', 'u2', 9)).toEqual([9]);
    expect(windows.add('b', 'other', 2)).toEqual([1, 2]);
  });

  it('forgets the least recently seen of all when every place is taken', () => {
    const windows = createMemberWindows<number>(small);
    for (const guild of ['a', 'b', 'c', 'd', 'e', 'f']) windows.add(guild, 'u', 1);

    expect(windows.add('f', 'u', 2)).toEqual([1, 2]);
    expect(windows.add('a', 'u', 2)).toEqual([2]);
  });

  it('holds the bounds of the contract through a flood of one server', () => {
    const windows = createMemberWindows<number>();
    windows.add('quiet', 'u', 1);
    for (let index = 0; index < 100_000; index += 1) windows.add('loud', String(index), index);

    expect(windows.add('quiet', 'u', 2)).toEqual([1, 2]);
    const { membersPerServer } = MEMBER_WINDOW_LIMITS;
    expect(windows.add('loud', String(100_000 - membersPerServer), 0)).toHaveLength(2);
    expect(windows.add('loud', '0', 0)).toHaveLength(1);
  });
});
