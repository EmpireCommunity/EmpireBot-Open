import type { AuthorizationRequest } from '@empirecommunity/bot-contracts';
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

    const open = { ...request, public: true, command: 'sample.hello' } as const;
    await expect(interimPorts.authorize(open)).resolves.toEqual({ allowed: true });
    // Neither and both do not compile: sent anyway, they are still refused.
    const both = { ...open, capability: 'core.setup' };
    for (const refused of [request, { ...request, capability: 'core.setup' }, both]) {
      await expect(interimPorts.authorize(refused as AuthorizationRequest)).resolves.toEqual({
        allowed: false,
        reasonKey: 'errors.denied',
      });
    }
  });
});
