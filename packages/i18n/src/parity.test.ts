import { describe, expect, test } from 'vitest';

import { findParityProblems } from './parity.js';

const catalogs = (pt: Record<string, unknown>, en: Record<string, unknown>) =>
  new Map([
    ['pt-BR', new Map(Object.entries(pt))],
    ['en', new Map(Object.entries(en))],
  ]);

describe('findParityProblems', () => {
  test('accepts equal namespaces and nested keys with different texts', () => {
    const result = findParityProblems(catalogs({ core: { a: { b: 'um' } } }, { core: { a: { b: 'one' } } }));

    expect(result).toEqual([]);
  });

  test('compares keys without their variant suffixes, each language with its own plural categories', () => {
    const result = findParityProblems(
      catalogs(
        {
          core: {
            items_one: 'x',
            items_many: 'x',
            items_other: 'x',
            items_female_one: 'x',
            items_female_many: 'x',
            items_female_other: 'x',
            thanks: 'x',
            thanks_female: 'x',
            thanks_male: 'x',
          },
        },
        { core: { items_one: 'x', items_other: 'x', thanks: 'x' } },
      ),
    );

    expect(result).toEqual([]);
  });

  const en = { core: { n_one: 'x', n_other: 'x' } };
  const pt = { core: { n_one: 'x', n_many: 'x', n_other: 'x' } };

  test.each([
    ['a plural category missing', { core: { n_one: 'x', n_other: 'x' } }, en, 'pt-BR/core: missing key "n_many"'],
    ['a category of another language', pt, pt, 'en/core: "n_many": not a plural category of this language'],
    ['a key plural in one language only', pt, { core: { n: 'x' } }, 'en/core: "n" is plural'],
    ['a gendered plural with a category missing', { core: { ...pt.core, n_male_one: 'x' } }, en, 'missing key "n_male_many"'],
    ['no neutral form', { core: { a_female: 'x' } }, { core: { a: 'x' } }, 'pt-BR/core: "a" lacks the form without'],
    ['a key missing in one locale', { core: { a: 'x', b: 'y' } }, { core: { a: 'x' } }, 'en/core: missing key "b"'],
    ['a key only in the second locale', { core: {} }, { core: { a: 'x' } }, 'pt-BR/core: missing key "a"'],
    ['a missing namespace', { core: { a: 'x' } }, {}, 'en: missing namespace "core"'],
    ['an empty text', { core: { a: '' } }, { core: { a: 'x' } }, 'pt-BR/core: a: expected a non-empty string'],
    ['a value that is not text', { core: { a: 1 } }, { core: { a: 'x' } }, 'pt-BR/core: a: expected a non-empty'],
    ['a file that is not an object', { core: 'x' }, { core: {} }, 'pt-BR/core: (root): expected'],
    ['no catalog at all', {}, {}, 'no catalog files found'],
  ])('reports %s', (_case, pt, en, expected) => {
    const result = findParityProblems(catalogs(pt, en));

    expect(result.join('\n')).toContain(expected);
  });
});
