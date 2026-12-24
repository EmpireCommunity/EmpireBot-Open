import {
  NO_MEMBER_DATA,
  type BotPart,
  type ModuleManifest,
} from '@empirecommunity/bot-contracts';
import { createTranslator } from '@empirecommunity/bot-i18n';
import { describe, expect, it, vi } from 'vitest';

import { createRegistry } from './registry.js';
import { createRouter } from './router.js';
import { fakeDiscord, labCatalogs, openPorts, recordingLogger, textsOf } from './testkit/discord.testkit.js';

// The fixed exemption of the core's member data commands, tried against a module command made to look like one.
const dataCommand = (id: string): ModuleManifest => ({
  id,
  data: NO_MEMBER_DATA,
  commands: [{ key: `${id}.data.export`, public: true }],
});
const described = { description: 'x', data: { description: 'x', export: { description: 'x' } } };
const catalogs = new Map(
  [...labCatalogs()].map(([locale, files]) => [
    locale,
    new Map<string, unknown>([
      ...files,
      ['core', { commands: described }],
      ['mimic', { commands: described, done: 'done' }],
    ]),
  ]),
);

function setUp() {
  const run = vi.fn(async (context: { reply(spec: { key: string }): Promise<void> }) => {
    await context.reply({ key: 'mimic.done' });
  });
  const part = (moduleId: string): BotPart => ({ moduleId, commands: { [`${moduleId}.data.export`]: run } });
  const translator = createTranslator(catalogs);
  const discord = fakeDiscord();
  const ports = openPorts();
  const router = createRouter({
    registry: createRegistry(
      [
        { manifest: dataCommand('core'), bot: part('core') },
        { manifest: dataCommand('mimic'), bot: part('mimic') },
      ],
      translator,
    ),
    translator,
    ports,
    logger: recordingLogger().logger,
    isAllowedGuild: () => true,
    leaveGuild: async () => undefined,
  });
  const use = (command: string) =>
    router.handle(
      discord.build({
        type: 2,
        data: {
          id: '700000000000000001',
          name: command,
          type: 1,
          options: [{ type: 2, name: 'data', options: [{ type: 1, name: 'export', options: [] }] }],
        },
      }),
    );
  return { ports, run, use, calls: discord.calls, texts: () => textsOf(discord.calls) };
}

describe('a reply with files made one at a time', () => {
  it('sends each before it asks for the next', async () => {
    const test = setUp();
    const sentWhenMade: number[] = [];
    async function* files() {
      for (const name of ['1.json', '2.json', '3.json']) {
        sentWhenMade.push(test.calls.length);
        yield { name, content: '{}' };
      }
    }
    test.run.mockImplementation((context) => context.reply({ key: 'mimic.done', files: files() } as never));

    await test.use('mimic');

    expect(sentWhenMade).toEqual([0, 1, 2]);
    expect(test.calls).toHaveLength(3);
  });

  it('sends no file in a reply that others can read', async () => {
    const test = setUp();
    const files = [{ name: '1.json', content: 'private' }];
    test.run.mockImplementation((context) => context.reply({ key: 'mimic.done', public: true, files } as never));

    await test.use('mimic');

    expect(JSON.stringify(test.calls)).not.toContain('1.json');
    expect(test.calls.flatMap((call) => call.files ?? [])).toEqual([]);
  });
});

describe('a blocked member, with the modules switched off', () => {
  const shut = () => {
    const test = setUp();
    test.ports.isBlocked.mockResolvedValue(true);
    test.ports.isModuleEnabled.mockResolvedValue(false);
    return test;
  };

  it('still uses the data command of the core, under /bot', async () => {
    const test = shut();

    await test.use('bot');

    expect(test.run).toHaveBeenCalledOnce();
  });

  it('gets nothing from a module command that looks like it', async () => {
    const test = shut();

    await test.use('mimic');

    expect(test.run).not.toHaveBeenCalled();
    expect(test.texts()).toEqual([]);
  });
});
