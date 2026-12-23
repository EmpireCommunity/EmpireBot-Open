import { describe, expect, it } from 'vitest';

import { alertMessages } from './alert-sender.js';
import { pageButtons, pageNumber, pageOf } from './core-screen.js';
import { labTranslator } from './testkit/discord.testkit.js';

describe('an alert message', () => {
  const line = (index: number) => ({
    key: 'core.alerts.module',
    params: { module: `module-${index}`, by: 'web' },
  });

  it('takes as many messages as its lines need, and leaves none out', () => {
    const lines = Array.from({ length: 200 }, (_, index) => line(index));

    const messages = alertMessages(labTranslator(), 'en', lines);

    expect(messages.length).toBeGreaterThan(1);
    expect(Math.max(...messages.map(({ length }) => length))).toBeLessThanOrEqual(2000);
    expect(messages.join('\n').split('\n')).toEqual(lines.flatMap((one) => alertMessages(labTranslator(), 'en', [one])));
  });

  it('cuts a line too long for one message rather than dropping it', () => {
    const long = { key: 'core.alerts.module', params: { module: 'x'.repeat(3000), by: 'web' } };

    const [message, ...more] = alertMessages(labTranslator(), 'en', [long]);

    expect(more).toEqual([]);
    expect(message).toHaveLength(2000);
  });

  it('escapes what a line repeats', () => {
    const [text] = alertMessages(labTranslator(), 'en', [
      { key: 'core.alerts.module', params: { module: '<@1>', by: '**web**' } },
    ]);

    expect(text).toContain(String.raw`\<@1>`);
    expect(text).toContain(String.raw`\*\*web\*\*`);
  });
});

describe('pages of a screen', () => {
  const items = Array.from({ length: 60 }, (_, index) => index);

  it('give every item once, with a button only where there is a page to go to', () => {
    expect([0, 1, 2].flatMap((page) => pageOf(items, page))).toEqual(items);
    expect([0, 1, 2].map((page) => pageButtons('go', items.length, page).map(({ shortId }) => shortId))).toEqual([
      ['1'],
      ['0', '2'],
      ['1'],
    ]);
    expect([pageNumber('2'), pageNumber('-1')]).toEqual([2, 0]);
  });
});
