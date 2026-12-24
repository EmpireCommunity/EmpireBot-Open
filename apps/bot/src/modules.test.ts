import { createRegistry } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { catalogTrees, installedManifests, installedModules } from './modules.js';

const translator = createTranslator(readCatalogs(catalogTrees));

describe('the installed bot', () => {
  it('passes every boot check with the shipped catalogs, and has the commands of moderation and the log', () => {
    const [moderation, messageLog] = [{}, {}] as Parameters<typeof installedModules>;
    const installed = installedModules(moderation, messageLog);
    expect(installed.map(({ manifest }) => manifest)).toEqual([...installedManifests]);

    const registry = createRegistry(installed, translator);

    for (const name of ['ban', 'unban', 'kick', 'mute', 'unmute', 'warn', 'unwarn', 'history']) {
      expect(registry.command('chat', `moderation.${name}`)?.moduleId).toBe('moderation');
    }
    for (const name of ['settings', 'show', 'list']) {
      expect(registry.command('chat', `message-log.${name}`)?.moduleId).toBe('message-log');
    }
    expect(registry.command('chat', 'sample.hello')).toBeUndefined();
  });
});
