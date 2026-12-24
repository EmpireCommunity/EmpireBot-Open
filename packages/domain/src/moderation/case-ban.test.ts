// Which ban is lifted: only the one whose reason is exactly what the bot sent for the case.
import { auditReason, type ModerationCase } from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { isCaseBan } from './context.js';

const AUTHOR = '100000000000000001';
const theCase = (more: Partial<ModerationCase> = {}) =>
  ({ number: 1, authorId: AUTHOR, reason: 'spam in #general', ...more }) as ModerationCase;
const sent = `#1 ${AUTHOR} spam in #general`;

describe('the ban of a case', () => {
  it.each<[string, string | null, boolean]>([
    ['with the reason sent', sent, true],
    ['with one character less', sent.slice(0, -1), false],
    ['with only the start of it', `#1 ${AUTHOR} `, false],
    ['with another reason', `#1 ${AUTHOR} other`, false],
    ['with more after it', `${sent}!`, false],
    ['of another author', `#1 100000000000000002 spam in #general`, false],
    ['of another case with the same number at its start', `#12 ${AUTHOR} spam in #general`, false],
    ['with an empty reason', '', false],
    ['with no reason', null, false],
  ])('%s', (_, reason, expected) => {
    expect(isCaseBan(theCase(), reason)).toBe(expected);
  });

  it.each<[string, string | null, boolean]>([
    ['any id, of 17 digits', '#1 10000000000000001 spam in #general', true],
    ['any id, of 19 digits', '#1 1000000000000000001 spam in #general', true],
    ['no id', '#1  spam in #general', false],
    ['something that is no id', '#1 someone spam in #general', false],
    ['another case', `#2 ${AUTHOR} spam in #general`, false],
  ])('once the author is erased, takes %s', (_, reason, expected) => {
    expect(isCaseBan(theCase({ authorId: null }), reason)).toBe(expected);
  });

  // The cut counts the URL-encoded form, so accents and emoji move it, and so does the length of the id.
  it.each(['10000000000000001', '1000000000000000001'])('compares after the cut, with the author %s', (author) => {
    const reason = 'é😀'.repeat(100);
    const cut = auditReason(`#1 ${author} ${reason}`);
    expect(cut.length).toBeLessThan(`#1 ${author} ${reason}`.length);

    for (const authorId of [author, null]) {
      expect(isCaseBan(theCase({ authorId, reason }), cut)).toBe(true);
      expect(isCaseBan(theCase({ authorId, reason }), [...cut].slice(0, -1).join(''))).toBe(false);
      expect(isCaseBan(theCase({ authorId, reason }), `#1 ${author} ${reason}`)).toBe(false);
    }
  });
});
