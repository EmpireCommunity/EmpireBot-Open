import { type BotPart, type ModuleManifest, NO_MEMBER_DATA } from '@empirecommunity/bot-contracts';
import type { Logger } from '@empirecommunity/bot-core';
import { type Catalogs, createTranslator, readCatalogs, sharedCatalogDirectory } from '@empirecommunity/bot-i18n';
import { Client, type Interaction } from 'discord.js';
import { vi } from 'vitest';

import type { CoreServices } from '../core-commands.js';
import type { GatewayPorts } from '../ports.js';
import { createRegistry } from '../registry.js';
import { createRouter } from '../router.js';

/**
 * Real discord.js objects built from synthetic payloads, with the REST methods replaced: nothing here has a token or
 * reaches the network.
 */

// For the tests under tools/, which cannot import a package by its name.
export { Secret } from '@empirecommunity/bot-core';
export { DiscordAPIError, Events, Status } from 'discord.js';

export const GUILD = '100000000000000001';
export const CHANNEL = '100000000000000002';
export const USER = '200000000000000001';
export const OTHER = '200000000000000002';
export const ROLE = '300000000000000001';
export const APPLICATION = '400000000000000001';

/** The value a test relies on being there. */
export function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}

export const labManifest: ModuleManifest = {
  id: 'lab',
  data: NO_MEMBER_DATA,
  capabilities: [{ key: 'lab.manage', sensitive: true }],
  commands: [
    {
      key: 'lab.echo',
      public: true,
      cooldownSeconds: 5,
      options: [
        { name: 'text', type: 'string', required: true, maxLength: 50 },
        { name: 'count', type: 'integer', minValue: 1, maxValue: 5 },
      ],
    },
    { key: 'lab.lock', capability: 'lab.manage', defer: 'public' },
    { key: 'lab.who', public: true, options: [{ name: 'who', type: 'user' }] },
    {
      key: 'lab.pair',
      public: true,
      options: [
        { name: 'first', type: 'user' },
        { name: 'second', type: 'user' },
      ],
    },
    { key: 'lab.search', public: true, options: [{ name: 'q', type: 'string', autocomplete: true }] },
    { key: 'lab.form', public: true },
    { key: 'lab.admin', capability: 'lab.manage', options: [{ name: 'q', type: 'string', autocomplete: true }] },
    { key: 'lab.inspect', type: 'user', public: true },
  ],
  components: [
    { action: 'tap', type: 'button', public: true, command: 'lab.echo', defer: 'update' },
    { action: 'press', type: 'button', public: true, command: 'lab.echo' },
    { action: 'pick', type: 'select', public: true, command: 'lab.echo' },
    {
      action: 'note',
      type: 'modal',
      public: true,
      command: 'lab.form',
      fields: [{ id: 'body', style: 'short', required: true, maxLength: 20 }],
    },
    { action: 'purge', type: 'button', capability: 'lab.manage', command: 'lab.admin' },
    { action: 'edit', type: 'modal', capability: 'lab.manage', fields: [{ id: 'body', style: 'short', maxLength: 20 }] },
  ],
};

const OPTION_NAMES: Record<string, string[]> = {
  echo: ['text', 'count'],
  lock: [],
  who: ['who'],
  pair: ['first', 'second'],
  search: ['q'],
  form: [],
  admin: ['q'],
};

function labTexts() {
  const commands = Object.entries(OPTION_NAMES).map(([name, options]) => [
    name,
    {
      description: name,
      options: Object.fromEntries(options.map((option) => [option, { description: option }])),
    },
  ]);
  return {
    commands: { description: 'lab', ...Object.fromEntries(commands), inspect: { name: 'Inspect' } },
    components: { note: { title: 'Note', fields: { body: 'Body' } }, edit: { title: 'Edit', fields: { body: 'Body' } } },
    done: 'done',
    said: 'said {{text}}',
    button: 'Tap',
  };
}

export function labCatalogs(): Catalogs {
  const shared = readCatalogs([sharedCatalogDirectory]);
  return new Map(
    [...shared].map(([locale, files]) => [locale, new Map<string, unknown>([...files, ['lab', labTexts()]])]),
  );
}

type Context = Parameters<NonNullable<BotPart['commands']>[string]>[0];

const answer = (isPublic = false) =>
  vi.fn(async (context: Pick<Context, 'reply'>) => {
    await context.reply({ key: 'lab.done', public: isPublic });
  });

export function labBot() {
  const commands = Object.fromEntries((labManifest.commands ?? []).map(({ key }) => [key, answer()]));
  // Replies as the command deferred: in public.
  commands['lab.lock'] = answer(true);
  return {
    moduleId: 'lab',
    commands: commands as unknown as NonNullable<BotPart['commands']>,
    autocomplete: {
      'lab.search': vi.fn(async () => undefined),
      'lab.admin': vi.fn(async () => undefined),
    } as NonNullable<BotPart['autocomplete']>,
    components: { tap: answer(), press: answer(), pick: answer(), purge: answer() } as unknown as NonNullable<
      BotPart['components']
    >,
    modals: { note: answer(), edit: answer() } as unknown as NonNullable<BotPart['modals']>,
  };
}

export function recordingLogger() {
  const entries: { level: string; event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const write = (level: string) => (event: string, fields: Readonly<Record<string, unknown>> = {}) => {
    entries.push({ level, event, fields });
  };
  const logger: Logger = {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    fatal: write('fatal'),
  };
  return { logger, entries };
}

export function openPorts() {
  return {
    isBlocked: vi.fn<GatewayPorts['isBlocked']>(async () => false),
    isModuleEnabled: vi.fn<GatewayPorts['isModuleEnabled']>(async () => true),
    authorize: vi.fn<GatewayPorts['authorize']>(async () => ({ allowed: true })),
    checkCooldown: vi.fn<GatewayPorts['checkCooldown']>(async () => ({ allowed: true })),
    resolveLocale: vi.fn<GatewayPorts['resolveLocale']>(async () => ({ member: 'en', guild: 'pt-BR', gender: null })),
  };
}

// Every core service refuses but the preferences: what the screens do is tested against the real services.
export function openServices(): CoreServices {
  const refused = async () => ({ ok: false, reasonKey: 'errors.denied' }) as const;
  return {
    preferences: { save: vi.fn<CoreServices['preferences']['save']>(async () => undefined) },
    permissions: { catalog: () => ({ capabilities: [], commands: [] }), view: refused, edit: refused },
    configuration: { listModules: refused, setModuleEnabled: refused, setServerLocale: refused },
    blocks: { block: refused, unblock: refused },
    suspensions: { lift: refused },
    alerts: { channel: refused, setChannel: refused },
    data: {
      export: vi.fn<CoreServices['data']['export']>(async () => ({ ok: false, retryAfterSeconds: 60 })),
      exportDelivered: vi.fn<CoreServices['data']['exportDelivered']>(async () => undefined),
      requestErase: vi.fn<CoreServices['data']['requestErase']>(async () => 'a'.repeat(22)),
      confirmErase: vi.fn<CoreServices['data']['confirmErase']>(async () => ({ status: 'expired' })),
    },
  };
}

const user = (id: string) => ({ id, username: `user${id.slice(-2)}`, discriminator: '0', avatar: null });

export const member = (id: string, roles: string[] = [ROLE]) => ({
  user: user(id),
  roles,
  permissions: '0',
  joined_at: '2020-01-01T00:00:00.000Z',
  deaf: false,
  mute: false,
  flags: 0,
});

const MESSAGE = {
  id: '500000000000000001',
  channel_id: CHANNEL,
  author: user(APPLICATION),
  content: '',
  timestamp: '2020-01-01T00:00:00.000Z',
  edited_timestamp: null,
  type: 0,
  attachments: [],
  embeds: [],
  mentions: [],
  mention_roles: [],
  mention_everyone: false,
  pinned: false,
  tts: false,
  flags: 0,
};

export interface Call {
  readonly method: 'post' | 'patch' | 'delete';
  readonly route: string;
  readonly body: Record<string, unknown> | undefined;
  /** What was attached: the library sends it beside the body. */
  readonly files?: readonly { readonly name: string; readonly data: Buffer }[];
}

/** As a bot holds it after the server arrived. The server itself stays out of the cache. */
export function cacheChannel(client: Client, data: { id: string; type: number; parent_id?: string | null }): void {
  const guilds = client.guilds as unknown as { _add(guild: object, cache: boolean): object };
  const channels = client.channels as unknown as { _add(channel: object, guild: object): unknown };
  const guild = guilds._add({ id: GUILD, unavailable: false, roles: [] }, false);
  channels._add({ guild_id: GUILD, ...data }, guild);
}

/** The text of every response, in order. */
export const textsOf = (calls: readonly Call[]): string[] =>
  calls.flatMap(({ body }) => {
    const data = (body?.['data'] ?? body) as { content?: string } | undefined;
    return data?.content === undefined ? [] : [data.content];
  });

export const labTranslator = () => createTranslator(labCatalogs());

export function fakeDiscord() {
  const client = new Client({ intents: [] });
  cacheChannel(client, { id: CHANNEL, type: 0 });
  const calls: Call[] = [];
  const record =
    (method: Call['method']) =>
    async (route: string, options?: { body?: Record<string, unknown>; files?: Call['files'] }) => {
      calls.push({ method, route, body: options?.body, ...(options?.files && { files: options.files }) });
      return MESSAGE;
    };
  Object.assign(client.rest, { post: record('post'), patch: record('patch'), delete: record('delete') });
  const internals = client as unknown as { actions: { InteractionCreate: { handle(data: unknown): void } } };

  const build = (payload: Record<string, unknown>): Interaction => {
    let built: Interaction | undefined;
    client.once('interactionCreate', (interaction) => {
      built = interaction;
    });
    internals.actions.InteractionCreate.handle({
      id: '600000000000000001',
      application_id: APPLICATION,
      token: 'synthetic-interaction-token',
      version: 1,
      guild_id: GUILD,
      channel: { id: CHANNEL, type: 0 },
      member: member(USER),
      locale: 'en-US',
      guild_locale: 'pt-BR',
      app_permissions: '0',
      entitlements: [],
      authorizing_integration_owners: {},
      context: 0,
      ...payload,
    });
    if (!built) throw new Error('the library built no interaction from the payload');
    return built;
  };
  return { client, calls, build };
}

export const slash = (subcommand: string, options: object[] = []) => ({
  type: 2,
  data: { id: '700000000000000001', name: 'lab', type: 1, options: [{ type: 1, name: subcommand, options }] },
});

export const autocomplete = (subcommand: string, options: object[]) => ({ ...slash(subcommand, options), type: 4 });

const componentPayload = (customId: string, componentType: number, values?: string[]) => ({
  type: 3,
  data: { custom_id: customId, component_type: componentType, ...(values && { values }) },
  message: MESSAGE,
});

export const button = (customId: string) => componentPayload(customId, 2);
export const select = (customId: string, values: string[]) => componentPayload(customId, 3, values);

export const modal = (customId: string, fields: Record<string, string>) => ({
  type: 5,
  data: {
    custom_id: customId,
    components: Object.entries(fields).map(([id, value]) => ({
      type: 18,
      component: { type: 4, custom_id: id, value },
    })),
  },
});

export function harness(options: { allowedGuilds?: string[] } = {}) {
  const discord = fakeDiscord();
  const bot = labBot();
  const ports = openPorts();
  const { logger, entries } = recordingLogger();
  const translator = createTranslator(labCatalogs());
  const registry = createRegistry([{ manifest: labManifest, bot }], translator);
  const leaveGuild = vi.fn(async () => undefined);
  const router = createRouter({
    registry,
    translator,
    ports,
    logger,
    isAllowedGuild: (guildId) => !options.allowedGuilds || options.allowedGuilds.includes(guildId),
    leaveGuild,
    newReference: () => 'ref-1',
  });
  const send = (payload: Record<string, unknown>) => router.handle(discord.build(payload));
  const handlers = [bot.commands, bot.autocomplete, bot.components, bot.modals].flatMap((byName) =>
    Object.values(byName as Record<string, () => unknown>),
  );
  /** How many different handlers ran. */
  const handled = () => handlers.filter((handler) => vi.mocked(handler).mock.calls.length > 0).length;
  const texts = () => textsOf(discord.calls);
  return { ...discord, bot, ports, entries, leaveGuild, router, send, handled, texts };
}
