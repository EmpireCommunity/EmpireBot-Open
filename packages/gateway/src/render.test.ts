import { createTranslator } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { createRenderer } from './render.js';

const texts = { items_one: '{{count}} item of {{who}}', items_other: '{{count}} items of {{who}}' };
const translator = createTranslator(new Map([['en', new Map([['lab', texts]])]]));

describe('a rendered message', () => {
  it('picks the plural form from the number and still escapes the text beside it', () => {
    const renderer = createRenderer(translator, 'lab', () => undefined);

    const { content } = renderer.message({ key: 'lab.items', params: { count: 1, who: '<@1>' } }, {
      locale: 'en',
      gender: null,
    });

    expect(content).toBe('1 item of \\<@1>');
  });
});

describe('the gender of a text', () => {
  const gendered = createTranslator(
    new Map([['en', new Map([['lab', { done: 'done', done_female: 'done, her', done_male: 'done, him' }]])]]),
  );
  const renderer = createRenderer(gendered, 'lab', () => undefined);
  const voice = { locale: 'en', gender: 'female' } as const;

  it.each([
    ['of who is answered', {}, 'done, her'],
    ['the module names another', { gender: 'male' }, 'done, him'],
    ['the module asks for the neutral form', { gender: null }, 'done'],
  ] as const)('is %s', (_, named, expected) => {
    expect(renderer.message({ key: 'lab.done', ...named }, voice).content).toBe(expected);
  });
});

describe('a message Discord would refuse', () => {
  const renderer = createRenderer(translator, 'lab', (action) => ({ action, type: 'select', public: true }));
  const select = (options: number) => ({
    kind: 'string' as const,
    action: 'pick',
    shortId: 'x',
    placeholderKey: 'lab.items_other',
    options: Array.from({ length: options }, (_, index) => ({ value: String(index), label: 'one' })),
  });

  it.each([
    ['more than 25 options', { key: 'lab.items_other', selects: [select(26)] }],
    ['more than 5 rows', { key: 'lab.items_other', selects: Array.from({ length: 6 }, () => select(1)) }],
  ])('is not built: %s', (_, spec) => {
    expect(() => renderer.message(spec, { locale: 'en', gender: null })).toThrow(/more than/);
  });
});
