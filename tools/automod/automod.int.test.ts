// Automod's settings (docs/contracts/messages.md, "Settings"): the screens, the real authorize, write and moderation
// services and alerts on a real PostgreSQL with the rights of bot, over a fake Discord.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type {
  BotPart,
  CommandContext,
  ComponentContext,
  MessageSpec,
  ModerationPort,
  ReplySpec,
} from '../../packages/contracts/src/index.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { createStaffNotices } from '../../packages/core/src/alerts/staff-notices.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createConfigurationService } from '../../packages/core/src/services/configuration.js';
import type { Staff } from '../../packages/core/src/services/staff.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { insertRuleDeletion } from '../../packages/db/src/audit.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { createAutomodSetup } from '../../packages/domain/src/automod/setup.js';
import { createModerationService } from '../../packages/domain/src/moderation/service.js';
import { createAutomodPort } from '../../packages/gateway/src/automod-port.js';
import { createMirror } from '../../packages/gateway/src/mirror.js';
import { createRenderer } from '../../packages/gateway/src/render.js';
import { createTranslator, readCatalogs, sharedCatalogDirectory } from '../../packages/i18n/src/index.js';
import { automodBotPart } from '../../packages/modules/src/automod/bot.js';
import { automodManifest } from '../../packages/modules/src/automod/index.js';
import { moderationManifest } from '../../packages/modules/src/moderation/index.js';

const id = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const GUILD = id(1);
const OWNER = id(10);
const HELPER = id(11);
const BOT = id(13);
const BOT_ROLE = id(100);
const MODS = id(104);
const PLAIN = id(105);
/** A role of an integration, with a permission of staff. */
const MANAGED = id(106);
const BAIT = id(500);
const CHAT = id(501);
const HIDDEN = id(502);

const PermissionFlagsBits = {
  ViewChannel: 1n << 10n,
  ManageMessages: 1n << 13n,
  ModerateMembers: 1n << 40n,
  BanMembers: 1n << 2n,
};

const manifests = [coreManifest, moderationManifest, automodManifest];
const owner: Staff = { actor: { kind: 'member', userId: OWNER }, interaction: { actorRoleIds: [] } };
const helper: Staff = { actor: { kind: 'member', userId: HELPER }, interaction: { actorRoleIds: [MODS] } };
const translator = createTranslator(readCatalogs([sharedCatalogDirectory]), (key) => {
  throw new Error(`missing ${key}`);
});
const renderer = createRenderer(translator, 'automod', (action) =>
  automodManifest.components.find((component) => component.action === action),
);

let database: TestDatabase;
let authorizer: ReturnType<typeof createAuthorizer>;
let configuration: ReturnType<typeof createConfigurationService>;
let part: BotPart;

// What Discord holds: the bot may do all but ban, and the chat had a message just now.
const held = new Set<bigint>([
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ModerateMembers,
]);
const channel = (channelId: string, lastMessageId: string | null = null) =>
  [
    channelId,
    {
      id: channelId,
      type: 0,
      parentId: null,
      lastMessageId,
      isThread: () => false,
      permissionsFor: () => ({ has: () => true }),
    },
  ] as const;
const justNow = String((BigInt(Date.now()) - 1_420_070_400_000n) << 22n);
const cache = new Map<string, ReturnType<typeof channel>[1]>([channel(BAIT), channel(CHAT, justNow)]);
const guild = {
  systemChannelId: null,
  rulesChannelId: null,
  channels: { cache: { get: (channelId: string) => cache.get(channelId), some: () => false } },
  members: { me: { permissions: { has: (bit: bigint) => held.has(bit) } } },
};

function use(staff: Staff) {
  const replies: MessageSpec[] = [];
  const answer = async (spec: ReplySpec | MessageSpec) => {
    renderer.message(spec, { locale: 'pt-BR', gender: null });
    replies.push(spec);
  };
  const base = {
    guildId: GUILD,
    channelId: CHAT,
    requestId: id(999),
    actor: staff.actor,
    interaction: staff.interaction,
    locales: { member: 'en', guild: 'en' },
    reply: answer,
    update: answer,
  };
  const revision = async () => (await configuration.readSettings({ guildId: GUILD, moduleId: 'automod' })).revision;
  const last = () => replies.at(-1);
  return {
    last,
    said: () => [last()?.key, ...(last()?.lines ?? []).map((one) => one.key)],
    open: () => part.commands?.['automod.settings']?.({ ...base, options: {} } as unknown as CommandContext),
    press: async (action: string, values: string[] = [], shortId = 'home') =>
      part.components?.[action]?.({
        ...base,
        shortId,
        values,
        messageId: id(998),
      } as unknown as ComponentContext),
    change: async (action: string, section: string, values: string[]) =>
      part.components?.[action]?.({
        ...base,
        shortId: `${section}-${await revision()}`,
        values,
        messageId: id(998),
      } as unknown as ComponentContext),
  };
}

const settings = async () => (await configuration.readSettings({ guildId: GUILD, moduleId: 'automod' })).value;

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  const pool = database.pool('empirebot_bot');
  const logger = silentLogger();
  authorizer = createAuthorizer({ pool, manifests, requireTwoFactor: false, botUserId: () => BOT, logger });
  configuration = createConfigurationService({ pool, authorize: authorizer.authorize, manifests, logger });

  const mirror = createMirror({
    store: createMirrorStore(pool),
    logger,
    signal: new AbortController().signal,
    isAllowedGuild: () => true,
    requestMembers: (_, __, nonce) => {
      const member = (userId: string, roles: string[]) => ({
        user: { id: userId, username: 'u' },
        roles,
        joined_at: '2026-01-01T00:00:00.000Z',
      });
      const members = [member(OWNER, []), member(HELPER, [MODS]), member(BOT, [BOT_ROLE])];
      mirror.dispatch('GUILD_MEMBERS_CHUNK', { guild_id: GUILD, members, chunk_index: 0, chunk_count: 1, nonce }, 0);
    },
    lost: () => undefined,
    arrived: () => undefined,
    left: () => undefined,
  });
  const role = (roleId: string, position: number, permissions: bigint) => ({
    id: roleId,
    name: 'r',
    position,
    permissions: String(permissions),
    managed: false,
  });
  mirror.dispatch(
    'GUILD_CREATE',
    {
      id: GUILD,
      name: 'Server',
      owner_id: OWNER,
      joined_at: '2026-01-01T00:00:00.000Z',
      roles: [
        role(GUILD, 0, PermissionFlagsBits.ViewChannel),
        role(PLAIN, 1, 0n),
        role(MODS, 3, PermissionFlagsBits.ManageMessages),
        role(BOT_ROLE, 10, PermissionFlagsBits.ViewChannel),
        { ...role(MANAGED, 2, PermissionFlagsBits.ManageMessages), managed: true },
      ],
      channels: [
        { id: BAIT, type: 0 },
        { id: HIDDEN, type: 0, flags: 1 << 17 },
      ],
    },
    0,
  );
  await mirror.idle();
  await mirror.stop();

  for (const moduleId of ['moderation', 'automod']) {
    await configuration.setModuleEnabled({ guildId: GUILD, moduleId, enabled: true, staff: owner });
  }
  await database
    .pool('postgres')
    .query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
       VALUES ($1, $2, 'automod.configure', 'allow')`,
      [GUILD, MODS],
    );

  const moderation = createModerationService({
    pool,
    authorizer,
    port: {} as ModerationPort,
    staff: { tell: async () => true },
    limit: { punishments: 10, windowMinutes: 10, rules: 10 },
    logger,
  });
  // Only what the port reads of a server.
  const port = createAutomodPort(() => ({ guild, rest: {} }) as unknown as ReturnType<Parameters<typeof createAutomodPort>[0]>);
  const setup = createAutomodSetup({
    pool,
    configuration,
    authorize: authorizer.authorize,
    resumeRuleBans: (staff) => moderation.resumeRuleBans(staff),
    channels: async () => [
      { channelId: BAIT, overwrites: [] },
      { channelId: CHAT, overwrites: [] },
    ],
    channelFacts: port.channelFacts,
    missingPermissions: port.missingPermissions,
    botUserId: () => BOT,
    sensitive: ['moderation.ban'],
    messageContent: false,
  });
  part = automodBotPart({ setup, messages: { stage: 'guard', check: async () => null } });
});

afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

describe('the settings of automod', () => {
  it('shows what is off and what is missing, and each rule on its own screen', async () => {
    const screen = use(owner);
    await screen.open();
    expect(screen.said()).toEqual(
      expect.arrayContaining([
        'automod.settings.screen',
        'automod.settings.bait.off',
        'automod.settings.noContent',
        'automod.settings.permission.BanMembers',
        'automod.settings.staffExempt',
        'automod.settings.hidden',
      ]),
    );
    expect(screen.last()?.lines?.map((one) => one.params?.['id'])).toContain(MANAGED);
    for (const section of ['flood', 'repeated', 'bait', 'exempt', 'nonsense']) await screen.press('section', [section]);
    expect(screen.last()?.key).toBe('automod.settings.screen');
  });

  it('saves a rule, its action and its time, and the exemptions', async () => {
    const screen = use(owner);
    await screen.change('level', 'flood', ['normal']);
    await screen.change('time', 'flood', ['1h']);
    await screen.change('action', 'repeated', ['delete']);
    await screen.change('level', 'repeated', ['strict']);
    await screen.change('roles', 'exempt', [PLAIN]);
    await screen.change('channels', 'exempt', [CHAT]);

    expect(await settings()).toMatchObject({
      flood: { level: 'normal', action: 'mute', mute: '1h' },
      repeated: { level: 'strict', action: 'delete' },
      exemptRoleIds: [PLAIN],
      exemptChannelIds: [CHAT],
    });
    await screen.change('channels', 'exempt', []);
    await screen.press('home');
    expect(screen.said()).toContain('automod.settings.does.mute_1h');
    await screen.press('level', ['off'], 'flood-0');
    expect(screen.said()).toContain('errors.stale_revision');
  });

  it('refuses a busy channel, and takes a quiet one only after a yes of the same member', async () => {
    const screen = use(owner);
    await screen.change('channel', 'bait', [CHAT]);
    expect(screen.said()).toContain('automod.settings.errors.bait_busy');

    await screen.change('channel', 'bait', [BAIT]);
    const confirm = screen.last()?.buttons?.[0];
    expect(screen.last()?.key).toBe('automod.settings.errors.confirm_bait');

    const other = use(helper);
    await other.press('confirm', [], confirm?.shortId);
    expect(other.last()?.key).toBe('errors.stale_revision');

    await screen.press('confirm', [], confirm?.shortId);
    expect(await settings()).toMatchObject({ bait: { channelId: BAIT } });
  });

  it('lets only who may ban choose it, records them, and starts stopped bans again', async () => {
    const helping = use(helper);
    await helping.change('action', 'bait', ['ban']);
    expect(await settings()).toMatchObject({ bait: { action: 'mute' } });

    const screen = use(owner);
    await screen.change('action', 'bait', ['ban']);
    await screen.change('ban', 'bait', ['3d']);
    const state = async () =>
      (await database.pool('postgres').query('SELECT ban_saved_by::text AS by, bans_stopped_at FROM empirebot.automod_state'))
        .rows[0] as { by: string; bans_stopped_at: Date | null };
    expect((await state()).by).toBe(OWNER);

    await database.pool('postgres').query('UPDATE empirebot.automod_state SET bans_stopped_at = now()');
    await screen.press('section', ['bait']);
    expect(screen.said()).toContain('automod.settings.bansStopped');
    await screen.press('resume');
    expect((await state()).bans_stopped_at).toBeNull();
    await screen.change('channel', 'bait', []);
    expect(await settings()).toMatchObject({ bait: { channelId: null, action: 'ban', ban: '3d' } });
  });
});

describe('a ban whose saver cannot be recorded', () => {
  it('is not saved either', async () => {
    const screen = use(owner);
    const admin = database.pool('postgres');
    await screen.change('action', 'bait', ['mute']);
    await admin.query(
      'ALTER TABLE empirebot.automod_state ADD CONSTRAINT refused_by_test CHECK (ban_saved_by IS NULL) NOT VALID',
    );

    await expect(screen.change('action', 'bait', ['ban'])).rejects.toThrow();
    await admin.query('ALTER TABLE empirebot.automod_state DROP CONSTRAINT refused_by_test');

    expect(await settings()).toMatchObject({ bait: { action: 'mute' } });
  });
});

describe('what staff hear and what is kept', () => {
  it('names who saved the ban in the alerts of the bait rule, and audits a deletion without punishment', async () => {
    const pool = database.pool('empirebot_bot');
    const sent: string[] = [];
    const staff = createStaffNotices({
      pool,
      logger: silentLogger(),
      windowMinutes: 10,
      send: async (_, __, lines) => (sent.push(...lines.map(({ key }) => key)), 'sent'),
    });
    await staff.tell(GUILD, [{ problem: 'bait_unqualified', rule: 'automod.bait', channelId: BAIT }]);
    await staff.tell(GUILD, [{ problem: 'missing_permission', rule: 'automod.flood' }]);
    await insertRuleDeletion(pool, GUILD, 'automod.flood', HELPER);

    expect(sent).toContain('moderation.alerts.bait_unqualified');
    expect(sent).toContain('moderation.alerts.ban_saved_by');
    expect(sent).toContain('moderation.alerts.missing_permission');
    // By a role the message carries, though the mirror does not have it yet.
    expect([await authorizer.isStaff(GUILD, id(20)), await authorizer.isStaff(GUILD, id(20), [MODS])]).toEqual([
      false,
      true,
    ]);
  });
});

describe('a mirror that is not fresh', () => {
  it('spares everyone, as who is staff cannot be told', async () => {
    await database
      .pool('postgres')
      .query("UPDATE empirebot.guild_sync SET heartbeat_at = now() - interval '2 minutes' WHERE guild_id = $1", [GUILD]);

    expect(await authorizer.isStaff(GUILD, id(20))).toBe(true);
  });
});
