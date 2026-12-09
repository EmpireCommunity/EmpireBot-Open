import { describe, expect, it } from 'vitest';

import { deliveredChannelOf, roleIdsOf, threadParentOf } from './roles.js';

const ID = '100000000000000001';
const PARENT = '100000000000000002';

describe('the roles of a member of an interaction', () => {
  it.each<[string, unknown]>([
    ['nothing', null],
    ['no member object', 'member'],
    ['no roles', {}],
    ['a role that is not text', { roles: [ID, 7] }],
  ])('are unknown, never empty, when there is %s', (_, member) => {
    expect(roleIdsOf(member)).toBeNull();
  });
});

describe('the channel of a raw interaction', () => {
  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['no id', { channel: { type: 12 } }],
    ['no channel', { id: ID }],
    ['a type that is not a number', { id: ID, channel: { type: '12' } }],
  ])('says nothing when the payload has %s', (_, data) => {
    expect(deliveredChannelOf(data)).toBeNull();
  });

  it.each<[unknown, string | null]>([
    [PARENT, PARENT],
    [undefined, null],
    [7, null],
  ])('keeps a parent only when it is text: %s', (parent, expected) => {
    const data = { id: ID, channel: { type: 12, parent_id: parent } };

    expect(deliveredChannelOf(data)).toEqual({ id: ID, channel: { type: 12, parentId: expected } });
  });
});

describe('the thread parent channel rules use', () => {
  const cached = (thread: boolean, parentId?: string) => ({ isThread: () => thread, parentId: parentId ?? null });

  it('prefers what the library holds over the payload', () => {
    const delivered = { type: 12, parentId: '9' };

    expect(threadParentOf(cached(true, PARENT), delivered)).toEqual({ threadParentId: PARENT });
    expect(threadParentOf(cached(false), delivered)).toEqual({});
    expect(threadParentOf(cached(true))).toEqual({ threadParentId: null });
  });

  // A rule is never skipped for want of knowing: with neither source the parent is unknown, not absent.
  it('counts as a thread with an unknown parent when neither source has the channel', () => {
    expect(threadParentOf(null)).toEqual({ threadParentId: null });
  });
});
