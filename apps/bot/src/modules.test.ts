import { createRegistry } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { catalogTrees, installedManifests, installedModules } from './modules.js';

const translator = createTranslator(readCatalogs(catalogTrees));

describe('the installed bot', () => {
  it('passes every boot check with the shipped catalogs', () => {
    const installed = installedModules({ query: () => Promise.reject(new Error('no database')) });
    expect(installed.map(({ manifest }) => manifest)).toEqual([...installedManifests]);
    expect(() => createRegistry(installed, translator)).not.toThrow();
  });

});
