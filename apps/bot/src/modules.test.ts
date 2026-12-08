import { createRegistry } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { catalogTrees, installed } from './modules.js';
import { interimPorts } from './ports.js';

const translator = createTranslator(readCatalogs(catalogTrees));

describe('the installed bot', () => {
  it('passes every boot check with the shipped catalogs', () => {
    expect(() => createRegistry(installed, translator)).not.toThrow();
  });

  it('allows only what is public until the permission system exists', async () => {
    const request = { actor: { kind: 'member', userId: '1' }, guildId: '2' } as const;

    await expect(interimPorts.authorize({ ...request, public: true })).resolves.toEqual({ allowed: true });
    for (const refused of [request, { ...request, capability: 'core.setup' }]) {
      await expect(interimPorts.authorize(refused)).resolves.toEqual({ allowed: false, reasonKey: 'errors.denied' });
    }
  });
});
