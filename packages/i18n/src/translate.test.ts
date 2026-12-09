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

const variants = tree('variants', {
  en: { items_one: '{{count}} item', items_other: '{{count}} items', thanks: 'thanks' },
  'pt-BR': {
    items_one: '{{count}} item',
    items_many: '{{count}} de itens',
    items_other: '{{count}} itens',
    thanks: 'grato(a)',
    thanks_female: 'grata',
  },
});

describe('translation', () => {
  it.each([
    ['en', 1, '1 item'],
    ['en', 0, '0 items'],
    ['pt-BR', 0, '0 item'],
    ['pt-BR', 2, '2 itens'],
    ['pt-BR', 1_000_000, '1000000 de itens'],
  ])('picks the plural form of %s for %i', (locale, count, text) => {
    expect(createTranslator(readCatalogs([variants])).translate(locale, 'lab.items', { count })).toBe(text);
  });

  it('picks the gender form of the member, then the neutral one', () => {
    const { translate } = createTranslator(readCatalogs([variants]));

    expect(translate('pt-BR', 'lab.thanks', {}, 'female')).toBe('grata');
    expect(translate('pt-BR', 'lab.thanks', {}, 'male')).toBe('grato(a)');
    expect(translate('pt-BR', 'lab.thanks')).toBe('grato(a)');
    expect(translate('en', 'lab.thanks', {}, 'female')).toBe('thanks');
    expect(translate('pt-BR', 'lab.items', { count: 2 }, 'female')).toBe('2 itens');
  });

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
