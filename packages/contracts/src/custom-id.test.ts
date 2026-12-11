import { describe, expect, it } from 'vitest';

import { buildCustomId, MAX_CUSTOM_ID_LENGTH, parseCustomId } from './custom-id.js';

const parts = { module: 'moderation', action: 'ban', shortId: 'Ab_-9' };

describe('custom id', () => {
  it('reads back what it builds, within the limit of Discord even at the longest', () => {
    const longest = { module: 'm'.repeat(32), action: 'a'.repeat(32), shortId: 's'.repeat(30) };

    expect(parseCustomId(buildCustomId(parts))).toEqual(parts);
    expect(buildCustomId(longest).length).toBeLessThanOrEqual(MAX_CUSTOM_ID_LENGTH);
    expect(parseCustomId(buildCustomId(longest))).toEqual(longest);
  });

  it.each([
    undefined,
    '',
    'moderation:v1:ban',
    'moderation:v1:ban:1:2',
    'moderation:v0:ban:1',
    'Moderation:v1:ban:1',
    'moderation:v1:BAN:1',
    'moderation:v1:ban:',
    'moderation:v1:ban:a b',
    'moderation:v1:ban:1\n',
    `moderation:v1:ban:${'1'.repeat(31)}`,
    `${'m'.repeat(33)}:v1:ban:1`,
    'x'.repeat(101),
  ])('refuses %j', (value) => {
    expect(parseCustomId(value)).toBeNull();
  });

  it('does not build from parts it would refuse', () => {
    expect(() => buildCustomId({ ...parts, shortId: 'a:b' })).toThrow('invalid custom id');
  });
});
