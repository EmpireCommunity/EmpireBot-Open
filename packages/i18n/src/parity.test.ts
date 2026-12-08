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

  test.each([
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
