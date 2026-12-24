import {
  NO_MEMBER_DATA,
  type BotPart,
  type CommandDeclaration,
  type ModuleManifest,
} from '@empirecommunity/bot-contracts';
import { createTranslator } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildCommandPayloads } from './payloads.js';
import { createRegistry } from './registry.js';
import { labBot, labCatalogs, labManifest, present } from './testkit/discord.testkit.js';

const translator = createTranslator(labCatalogs());

const boot = (manifest: ModuleManifest = labManifest, bot: BotPart = labBot(), catalogs = labCatalogs()) =>
  createRegistry([{ manifest, bot }], createTranslator(catalogs));

const withCommand = (command: CommandDeclaration): ModuleManifest => ({
  ...labManifest,
  commands: [...(labManifest.commands ?? []), command],
});

function catalogsWith(locale: string, change: (lab: Record<string, never>) => void) {
  const catalogs = labCatalogs();
  change(catalogs.get(locale)?.get('lab') as Record<string, never>);
  return catalogs;
}

const settings = {
  version: 1,
  schema: z.object({ limit: z.number() }),
  defaults: { limit: 1 },
  upgrade: (data: unknown) => data,
  capability: 'lab.manage',
};
const withSettings = (change: Partial<typeof settings> & { announce?: string[] }) =>
  boot({ ...labManifest, settings: { ...settings, ...change } });

const without = <T>(record: Readonly<Record<string, T>>, name: string) =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));

describe('boot checks', () => {
  it('finds commands by type and name, and components by module and action', () => {
    const registry = boot();

    expect(registry.command('chat', 'lab.echo')?.declaration.key).toBe('lab.echo');
    expect(registry.command('user', 'Inspect')?.declaration.key).toBe('lab.inspect');
    expect(registry.command('message', 'Inspect')).toBeUndefined();
    expect(registry.component('lab', 'note')?.kind).toBe('modal');
    expect(registry.component('other', 'note')).toBeUndefined();
  });

  const kept = { table: 'lab_note', column: 'user_id', purpose: 'p', retention: 'r', onErase: 'keep' } as const;

  it.each<[string, unknown]>([
    ['without data', undefined],
    ['that keeps a field and does not say why', { ...NO_MEMBER_DATA, fields: [kept] }],
  ])('stop a manifest %s', (_, data) => {
    expect(() => boot({ ...labManifest, data } as ModuleManifest)).toThrow('data');
  });

  const bot = labBot();

  it.each<[string, () => unknown, RegExp]>([
    [
      'a command without a handler',
      () => boot(labManifest, { ...bot, commands: without(bot.commands, 'lab.echo') }),
      /no command handler for lab\.echo/,
    ],
    [
      'a handler without a declaration',
      () => boot(labManifest, { ...bot, components: { ...bot.components, ghost: present(bot.components['tap']) } }),
      /without a declaration: ghost/,
    ],
    ['a missing autocomplete handler', () => boot(labManifest, { ...bot, autocomplete: {} }), /no autocomplete/],
    ['a missing modal handler', () => boot(labManifest, { ...bot, modals: {} }), /no modal handler/],
    ['the bot part of another module', () => boot(labManifest, { ...bot, moduleId: 'other' }), /of module other/],
    [
      'a module installed twice',
      () => createRegistry([{ manifest: labManifest, bot }, { manifest: labManifest, bot }], translator),
      /installed twice/,
    ],
    ['the id of the slash command of the core', () => boot({ id: 'bot', data: NO_MEMBER_DATA }, { moduleId: 'bot' }), /reserved/],
    [
      'a bot permission Discord does not have',
      () => boot({ ...labManifest, botPermissions: ['FlyAway'] }),
      /unknown permission FlyAway/,
    ],
    ['defaults the settings schema refuses', () => withSettings({ defaults: {} as never }), /defaults do not match/],
    ['settings of a capability nobody declares', () => withSettings({ capability: 'lab.other' }), /not declared/],
    ['an announced key the schema lacks', () => withSettings({ announce: ['nope'] }), /nope is not in the schema/],
    ['a key announced twice', () => withSettings({ announce: ['limit', 'limit'] }), /announced twice/],
    [
      'a command with neither a capability nor public',
      () => boot(withCommand({ key: 'lab.open' })),
      /either a capability or public/,
    ],
    [
      'both at once',
      () => boot(withCommand({ key: 'lab.open', capability: 'lab.manage', public: true })),
      /either a capability or public/,
    ],
    [
      'a capability that is not declared',
      () => boot(withCommand({ key: 'lab.open', capability: 'lab.other' })),
      /not declared/,
    ],
    ['a key of another module', () => boot(withCommand({ key: 'other.open', public: true })), /not of this module/],
    [
      'a command that is also a group',
      () => boot(withCommand({ key: 'lab.echo.more', public: true })),
      /both a command and a group/,
    ],
    [
      'permissions on one slash subcommand',
      () => boot(withCommand({ key: 'lab.open', public: true, defaultMemberPermissions: ['ManageGuild'] })),
      /permissions of the manifest/,
    ],
    [
      'an unknown permission name',
      () => boot({ ...labManifest, defaultMemberPermissions: ['ManageEverything'] }),
      /unknown permission/,
    ],
    [
      'an intent that is never requested',
      () => boot({ ...labManifest, intents: ['GuildPresences' as never] }),
      /intents/,
    ],
    ...(['button', 'select', 'modal'] as const).map((type): [string, () => unknown, RegExp] => [
      `a public ${type} that names no command`,
      () => {
        const fields = type === 'modal' ? { fields: [{ id: 'body', style: 'short' as const, maxLength: 20 }] } : {};
        return boot({ ...labManifest, components: [{ action: 'tap', type, public: true, ...fields }] });
      },
      /public component names its command/,
    ]),
    [
      'a component of an unknown command',
      () =>
        boot({ ...labManifest, components: [{ action: 'tap', type: 'button', public: true, command: 'lab.gone' }] }),
      /is not a command/,
    ],
    [
      'a fraction on an integer option',
      () => boot(withCommand({ key: 'lab.open', public: true, options: [{ name: 'n', type: 'integer', minValue: 0.5 }] })),
      /whole numbers/,
    ],
    [
      'a name with an ASCII apostrophe',
      () => boot(labManifest, bot, catalogsWith('pt-BR', (lab) => Object.assign(lab['commands'] as unknown as object, { name: "d'agua" }))),
      /not a valid command name/,
    ],
    [
      'two subcommands with the same name in one language',
      () =>
        boot(
          labManifest,
          bot,
          catalogsWith('pt-BR', (lab) => {
            const commands = lab['commands'] as unknown as Record<string, object>;
            Object.assign(commands['lock'] as object, { name: 'echo' });
          }),
        ),
      /same name/,
    ],
    [
      'a text missing in one language',
      () => boot(labManifest, bot, catalogsWith('pt-BR', (lab) => delete (lab['commands'] as never)['echo'])),
      /catalog pt-BR lacks lab\.commands\.echo\.description/,
    ],
    [
      'a description over 100 characters',
      () =>
        boot(
          labManifest,
          bot,
          catalogsWith('en', (lab) => Object.assign(lab['commands'] as unknown as object, { description: 'x'.repeat(101) })),
        ),
      /1 to 100/,
    ],
    [
      'a modal without its title',
      () => boot(labManifest, bot, catalogsWith('en', (lab) => delete (lab['components'] as never)['note'])),
      /lab\.components\.note\.title/,
    ],
    [
      'more than 15 user commands',
      () => {
        const keys = Array.from({ length: 16 }, (_, index) => `many.u${index}`);
        const many: ModuleManifest = {
          id: 'many',
          data: NO_MEMBER_DATA,
          commands: keys.map((key) => ({ key, type: 'user', public: true })),
        };
        const named = Object.fromEntries(keys.map((key, index) => [`u${index}`, { name: `n${index}` }]));
        const catalogs = new Map(
          ['en', 'pt-BR'].map((locale) => [locale, new Map([['many', { commands: named }]])] as const),
        );
        return buildCommandPayloads([many], createTranslator(catalogs), 'global');
      },
      /more than 15 commands/,
    ],
    [
      'a command over 8000 characters',
      () => {
        const names = Array.from({ length: 25 }, (_, index) => `o${index}`);
        const values = Array.from({ length: 4 }, (_, index) => `${index}`.padEnd(90, 'x'));
        const big: ModuleManifest = {
          id: 'big',
          data: NO_MEMBER_DATA,
          commands: [
            {
              key: 'big',
              public: true,
              options: names.map((name) => ({ name, type: 'string', choices: values })),
            },
          ],
        };
        const choices = Object.fromEntries(values.map((value) => [value, value]));
        const options = Object.fromEntries(names.map((name) => [name, { description: 'd', choices }]));
        const text = { commands: { description: 'd', options } };
        const catalogs = new Map(['en', 'pt-BR'].map((locale) => [locale, new Map([['big', text]])] as const));
        return buildCommandPayloads([big], createTranslator(catalogs), 'global');
      },
      /exceeds 8000/,
    ],
  ])('stops the boot on %s', (_, arrange, reason) => {
    expect(arrange).toThrow(reason);
  });
});

describe('command definitions', () => {
  it('puts English as the base text and Portuguese in the localizations', () => {
    const catalogs = catalogsWith('pt-BR', (lab) => Object.assign(lab['commands'] as unknown as object, { description: 'laboratório' }));

    const [chat, menu] = buildCommandPayloads([labManifest], createTranslator(catalogs), 'guild');

    expect(chat).toMatchObject({
      name: 'lab',
      description: 'lab',
      description_localizations: { 'pt-BR': 'laboratório' },
    });
    expect(menu).toEqual({ type: 2, name: 'Inspect', name_localizations: { 'pt-BR': 'Inspect' } });
  });
});
