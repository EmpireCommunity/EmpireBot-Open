import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { ConfigError, Secret } from '@empirecommunity/bot-core';
import { createTranslator } from '@empirecommunity/bot-i18n';
import { DiscordAPIError, Routes } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

import { deployCommands, type DeployTarget, parseDeployArguments } from './deploy.js';
import { buildCommandPayloads } from './payloads.js';
import { APPLICATION, GUILD, labCatalogs, labManifest, present } from './testkit/discord.testkit.js';

const translator = createTranslator(labCatalogs());
const manifest: ModuleManifest = { ...labManifest, defaultMemberPermissions: ['ManageGuild'] };

// What Discord answers for commands that were registered exactly as built: with ids, and without empty values.
function registered(scope: 'global' | 'guild') {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== false && !(Array.isArray(item) && item.length === 0))
        .map(([key, item]) => [key, strip(item)]),
    );
  };
  return buildCommandPayloads([manifest], translator, scope).map((payload, index) => ({
    ...(strip(payload) as typeof payload),
    id: String(index),
    version: '1',
    nsfw: false,
    description: payload.description ?? '',
  }));
}

async function run(target: DeployTarget, remote: object[], allowedGuildIds: string[] = []) {
  const get = vi.fn(async (route: string) => (route === Routes.currentApplication() ? { id: APPLICATION } : remote));
  const put = vi.fn<(route: string, options: { body: unknown }) => Promise<unknown[]>>(async () => []);
  const lines: string[] = [];
  const diff = await deployCommands({
    manifests: [manifest],
    translator,
    token: new Secret('synthetic-token'),
    allowedGuildIds,
    target,
    write: (line) => lines.push(line),
    rest: { get, put } as never,
  });
  return { diff, get, put, lines };
}

const dryRun = { guildId: GUILD, apply: false };
const apply = { guildId: GUILD, apply: true };

describe('command deploy', () => {
  it.each<[string[], DeployTarget]>([
    [['--global'], { guildId: null, apply: false }],
    [['--global', '--apply'], { guildId: null, apply: true }],
    [['--guild', GUILD], { guildId: GUILD, apply: false }],
    [['--apply', '--guild', GUILD], { guildId: GUILD, apply: true }],
  ])('reads %j', (args, target) => {
    expect(parseDeployArguments(args)).toEqual(target);
  });

  it.each<[string[]]>([
    [[]],
    [['--apply']],
    [['--guild']],
    [['--guild', 'my-server']],
    [['--guild', GUILD, '--global']],
    [['--global', '--guild', GUILD]],
    [['--globl']],
  ])('refuses %j', (args) => {
    expect(() => parseDeployArguments(args)).toThrow(ConfigError);
  });

  it('shows what would be created, changed and removed, and sends nothing', async () => {
    const [chat, menu] = registered('guild');
    const remote = [
      { ...chat, default_member_permissions: '8' },
      { type: 2, name: 'Old', id: '9' },
      { type: 1, name: 'gone', description: 'x', id: '8' },
    ];

    const { diff, put, lines } = await run(dryRun, remote);

    expect(diff).toEqual({
      created: [`user command "${menu?.name}"`],
      changed: ['/lab'],
      removed: ['user command "Old"', '/gone'],
    });
    expect(put).not.toHaveBeenCalled();
    expect(lines.at(-1)).toContain('dry run');
  });

  it('sees a default permission that was taken away', async () => {
    const remote = registered('guild').map((command) => ({ ...command, default_member_permissions: '32' }));

    const { diff } = await run(dryRun, remote);

    // The user command declares none, so the one registered would be removed by the overwrite.
    expect(diff.changed).toEqual(['user command "Inspect"']);
  });

  it.each<['global' | 'guild', string | null]>([
    ['global', null],
    ['guild', GUILD],
  ])('sends nothing when the %s commands are already as built', async (scope, guildId) => {
    const { put, get, lines } = await run({ guildId, apply: true }, registered(scope));

    expect(put).not.toHaveBeenCalled();
    expect(lines.at(-1)).toBe('nothing to change');
    expect(get.mock.calls[1]).toEqual([
      guildId ? Routes.applicationGuildCommands(APPLICATION, guildId) : Routes.applicationCommands(APPLICATION),
      { query: new URLSearchParams({ with_localizations: 'true' }) },
    ]);
  });

  it('overwrites with --apply and keeps the entry point command', async () => {
    const entryPoint = { type: 4, name: 'launch', id: '7', handler: 2 };

    const { put } = await run({ guildId: null, apply: true }, [entryPoint]);

    const [route, { body }] = present(put.mock.calls[0]);
    expect(route).toBe(Routes.applicationCommands(APPLICATION));
    expect(body).toEqual([...buildCommandPayloads([manifest], translator, 'global'), entryPoint]);
    expect((body as { contexts?: number[]; integration_types?: number[] }[])[0]).toMatchObject({
      contexts: [0],
      integration_types: [0],
    });
  });

  it('sends no installation contexts to one server', async () => {
    const { put } = await run(apply, []);

    expect(JSON.stringify(put.mock.calls[0])).not.toMatch(/contexts|integration_types/);
  });

  it('refuses a server outside the allow list before any request', async () => {
    const get = vi.fn();

    const refused = deployCommands({
      manifests: [manifest],
      translator,
      token: new Secret('synthetic-token'),
      allowedGuildIds: ['100000000000000009'],
      target: apply,
      write: () => undefined,
      rest: { get, put: vi.fn() } as never,
    });

    await expect(refused).rejects.toThrow('ALLOWED_GUILD_IDS');
    expect(get).not.toHaveBeenCalled();
  });

  it.each<[number, number]>([
    [401, 0],
    [400, 50035],
  ])('reports a refusal with status %i without the URL or the body', async (status, code) => {
    const errors = { 0: { name: { _errors: [{ code: 'BASE_TYPE_REQUIRED' }] } } };
    const refusal = new DiscordAPIError(
      { code, message: 'refused', errors } as never,
      code,
      status,
      'PUT',
      'https://discord.com/api/v10/private-url',
      { body: { private: true } } as never,
    );
    const lines: string[] = [];

    const failed = deployCommands({
      manifests: [manifest],
      translator,
      token: new Secret('synthetic-token'),
      allowedGuildIds: [],
      target: dryRun,
      write: (line) => lines.push(line),
      rest: { get: vi.fn().mockRejectedValue(refusal), put: vi.fn() } as never,
    });

    const error = await failed.catch((reason: unknown) => reason);
    if (status === 401) expect(error).toBeInstanceOf(ConfigError);
    else expect(lines).toEqual([`Discord refused: code 50035, status 400`, JSON.stringify(errors)]);
    expect(lines.join('\n')).not.toMatch(/private/);
  });
});
