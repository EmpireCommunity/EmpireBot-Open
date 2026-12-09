import { createRegistry } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { catalogTrees, installed } from './modules.js';

const translator = createTranslator(readCatalogs(catalogTrees));

describe('the installed bot', () => {
  it('passes every boot check with the shipped catalogs', () => {
    expect(() => createRegistry(installed, translator)).not.toThrow();
  });

});
