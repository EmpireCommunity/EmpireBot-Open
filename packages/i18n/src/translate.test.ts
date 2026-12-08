import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { readCatalogs, toLocale } from './catalog.js';
import { createTranslator } from './translate.js';

const folder = mkdtempSync(path.join(tmpdir(), 'catalog-test-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function tree(name: string, locales: Record<string, object>): string {
  const root = path.join(folder, name);
  for (const [locale, content] of Object.entries(locales)) {
    mkdirSync(path.join(root, locale), { recursive: true });
    writeFileSync(path.join(root, locale, 'lab.json'), JSON.stringify(content));
  }
  return root;
}

const first = tree('first', {
  en: { hello: 'Hello, {{name}}', only: 'only English' },
  'pt-BR': { hello: 'Olá, {{name}}' },
});

describe('translation', () => {
  it('fills placeholders once, in the language of the Discord locale', () => {
    const { translate } = createTranslator(readCatalogs([first]));

    expect(translate('pt-BR', 'lab.hello', { name: 'Ana' })).toBe('Olá, Ana');
    expect(translate('en-GB', 'lab.hello', { name: '{{name}}' })).toBe('Hello, {{name}}');
  });

  it('falls back to English, then to the key, and reports what is missing', () => {
    const missing = vi.fn();
    const { translate } = createTranslator(readCatalogs([first]), missing);

    expect(translate('pt-BR', 'lab.only')).toBe('only English');
    expect(translate('en', 'lab.constructor')).toBe('lab.constructor');
    expect(missing.mock.calls).toEqual([['lab.only'], ['lab.constructor']]);
  });

  it('refuses the same namespace in two trees', () => {
    const second = tree('second', { en: {}, 'pt-BR': {} });

    expect(() => readCatalogs([first, second])).toThrow('namespace "lab" is in two catalog trees');
  });

  it.each([
    ['pt-BR', 'pt-BR'],
    ['en-US', 'en'],
    ['de', 'en'],
    [null, 'en'],
  ])('reads the locale %s as %s', (discordLocale, locale) => {
    expect(toLocale(discordLocale)).toBe(locale);
  });
});
