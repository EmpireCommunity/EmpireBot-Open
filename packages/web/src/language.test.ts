import { describe, expect, it } from 'vitest';

import { pageLocale } from './language.js';

describe('the language of the page', () => {
  it.each([
    ['pt-BR,pt;q=0.9,en;q=0.8', 'pt-BR'],
    ['pt-PT', 'pt-BR'],
    ['en;q=0.5, PT-br', 'pt-BR'],
    ['en-US,pt-BR;q=0.9', 'en'],
    ['fr-FR,pt;q=0.9', 'en'],
    ['pt;q=0', 'en'],
    ['', 'en'],
    [undefined, 'en'],
  ])('of %j is %s', (header, locale) => {
    expect(pageLocale(header)).toBe(locale);
  });
});
