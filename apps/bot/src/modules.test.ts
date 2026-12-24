import { createRegistry } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { catalogTrees, installedManifests, installedModules } from './modules.js';

const translator = createTranslator(readCatalogs(catalogTrees));

describe('the installed bot', () => {
  it('passes every boot check with the shipped catalogs, and has the 8 commands of moderation', () => {
    const installed = installedModules(
      {} as Parameters<typeof installedModules>[0],
      {} as Parameters<typeof installedModules>[1],
      {} as Parameters<typeof installedModules>[2],
      { messages: { stage: 'guard' } } as Parameters<typeof installedModules>[3],
    );
    expect(installed.map(({ manifest }) => manifest)).toEqual([...installedManifests]);

    const registry = createRegistry(installed, translator);

    for (const name of ['ban', 'unban', 'kick', 'mute', 'unmute', 'warn', 'unwarn', 'history']) {
      expect(registry.command('chat', `moderation.${name}`)?.moduleId).toBe('moderation');
    }
    expect(registry.command('chat', 'automod.settings')?.moduleId).toBe('automod');
    expect(registry.command('chat', 'sample.hello')).toBeUndefined();
  });
});
