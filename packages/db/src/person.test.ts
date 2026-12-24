import { describe, expect, it } from 'vitest';

import { personFilter } from './person.js';

const PERSON = { guildId: '1', userId: '10' };

describe('the filter of the rows of a person', () => {
  it('names the server and the member, or the member alone for a table with no server', () => {
    expect(personFilter(PERSON)).toEqual({ where: 'guild_id = $1 AND user_id = $2', values: ['1', '10'] });
    expect(personFilter(PERSON, { column: 'author_id', perServer: false })).toEqual({
      where: 'author_id = $1',
      values: ['10'],
    });
  });

  // Built from nothing, it would reach the rows of everyone else.
  it.each([
    ['no member', { guildId: '1', userId: '' }, undefined],
    ['a member that is not an id', { guildId: '1', userId: '10 OR true' }, undefined],
    ['no server', { guildId: '', userId: '10' }, undefined],
    ['a column that is not a name', PERSON, { column: 'user_id = user_id OR user_id' }],
  ])('is refused with %s', (_, person, options) => {
    expect(() => personFilter(person, options)).toThrow('does not name one member');
  });
});
