// The write services against a real PostgreSQL, with the rights of bot and the real permission check.
import {
  NO_MEMBER_DATA,
  type ModuleManifest,
} from '@empirecommunity/bot-contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createAuthorizer } from '../authorization/authorizer.js';
import { coreManifest } from '../manifest.js';
import { createTestDatabase, runMigrate, silentLogger, type TestDatabase } from '../testkit/database.testkit.js';
import { createBlockService } from './blocking.js';
import { createConfigurationService, InvalidSettingsError } from './configuration.js';
import { createPermissionService } from './permissions.js';
import { createPreferenceService } from './preferences.js';
import type { Staff } from './staff.js';

const GUILD = '1';
const OWNER = '10';
const MOD = '11';
const OTHER = '12';
const BOT = '13';
const MODS = '100';
const MEMBERS = '101';
const BOTS = '102';
const CHANNEL = '200';

const lab: ModuleManifest = {
  id: 'lab',
  data: NO_MEMBER_DATA,
  capabilities: [
    { key: 'lab.ban', sensitive: false },
    { key: 'lab.configure', sensitive: false },
  ],
  commands: [{ key: 'lab.ban', capability: 'lab.ban' }],
  settings: {
    version: 2,
    schema: z.object({ limit: z.number().int().max(10) }),
    defaults: { limit: 3 },
    upgrade: (data) => {
      const { max } = data as { max?: number };
      if (max === undefined) throw new TypeError('not the data of version 1');
      return { limit: max };
    },
    capability: 'lab.configure',
  },
};
const manifests = [coreManifest, lab];

const owner: Staff = { actor: { kind: 'member', userId: OWNER } };
const mod: Staff = { actor: { kind: 'member', userId: MOD } };
const stranger: Staff = { actor: { kind: 'member', userId: OTHER } };
const denied = { ok: false, reasonKey: 'errors.denied' };
const logger = silentLogger();

let database: TestDatabase;
let authorizerOptions: Parameters<typeof createAuthorizer>[0];
let authorizer: ReturnType<typeof createAuthorizer>;
let permissions: ReturnType<typeof createPermissionService>;
let blocks: ReturnType<typeof createBlockService>;
let configuration: ReturnType<typeof createConfigurationService>;
let preferences: ReturnType<typeof createPreferenceService>;

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

/** The rows the services wrote, not those the database triggers add on their own. */
const audited = () =>
  query(
    `SELECT actor_id, action, target_kind, target_id, outcome, reason
       FROM empirebot.audit_event WHERE actor_kind = 'member' ORDER BY id`,
  );

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  await query(`
    INSERT INTO empirebot.guild (id, name, owner_id) VALUES (${GUILD}, 'g', ${OWNER});
    INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at)
      VALUES (${GUILD}, 'fresh', now(), now() + interval '1 hour');
    INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions, managed) VALUES
      (${GUILD}, ${GUILD}, 'everyone', 0, 0, false), (${GUILD}, ${MEMBERS}, 'members', 1, 0, false),
      (${GUILD}, ${MODS}, 'mods', 5, 32, false), (${GUILD}, ${BOTS}, 'bot', 9, 0, false);
    INSERT INTO empirebot.guild_channel (guild_id, channel_id, type, position, name)
      VALUES (${GUILD}, ${CHANNEL}, 0, 0, 'c');
    INSERT INTO empirebot.member (guild_id, user_id) VALUES
      (${GUILD}, ${OWNER}), (${GUILD}, ${MOD}), (${GUILD}, ${OTHER}), (${GUILD}, ${BOT});
    INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES
      (${GUILD}, ${MOD}, ${MODS}), (${GUILD}, ${BOT}, ${BOTS});
  `);
  const pool = database.pool('empirebot_bot');
  authorizerOptions = { pool, manifests, requireTwoFactor: false, botUserId: () => BOT, logger };
  authorizer = createAuthorizer(authorizerOptions);
  permissions = createPermissionService({ pool, authorizer, manifests });
  blocks = createBlockService({ pool, authorize: authorizer.authorize });
  configuration = createConfigurationService({ pool, authorize: authorizer.authorize, manifests, logger });
  preferences = createPreferenceService({ pool, logger });
});

afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

beforeEach(async () => {
  await query('DELETE FROM empirebot.permission_grant; DELETE FROM empirebot.command_rule');
  await query('DELETE FROM empirebot.member_block; DELETE FROM empirebot.guild_setting');
  await query('TRUNCATE empirebot.audit_event');
});

const grant = { roleId: MEMBERS, capability: 'lab.ban', effect: 'allow' } as const;
const revision = async () => {
  const read = await permissions.read({ guildId: GUILD, staff: owner });
  if (!read.ok) throw new Error(read.reasonKey);
  return read.revision;
};
const replace = (staff: Staff, set: object, at: number) =>
  permissions.replace({ guildId: GUILD, revision: at, set: { grants: [], commandRules: [], ...set }, staff });

describe('writing grants and command rules', () => {
  it('applies the difference, counts a revision and records who did it', async () => {
    const before = await revision();
    const rule = {
      commandKey: 'lab.ban',
      subjectType: 'channel',
      subjectId: CHANNEL,
      effect: null,
      cooldownSeconds: 5,
    };

    const result = await replace(owner, { grants: [grant], commandRules: [rule] }, before);

    expect(result).toEqual({ ok: true, revision: before + 1 });
    expect(await permissions.read({ guildId: GUILD, staff: owner })).toMatchObject({
      grants: [grant],
      commandRules: [rule],
    });
    expect(await audited()).toMatchObject([
      { actor_id: OWNER, action: 'core.permissions.manage', target_kind: 'role', target_id: MEMBERS },
      { actor_id: OWNER, action: 'core.permissions.manage', target_kind: 'channel', target_id: CHANNEL },
    ]);
  });

  it('lets one of two writers of the same revision through', async () => {
    const at = await revision();

    const results = await Promise.all([
      replace(owner, { grants: [grant] }, at),
      replace(owner, { grants: [{ ...grant, effect: 'deny' }] }, at),
    ]);

    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, reasonKey: 'errors.stale_revision' });
    expect(await audited()).toHaveLength(1);
  });

  it('writes nothing of a change with one entry the actor may not make, and records the attempt', async () => {
    const at = await revision();
    // Manage Server lets them use the command; it does not make them hold lab.ban.
    const set = { grants: [grant], commandRules: [] };

    const result = await replace(mod, set, at);

    expect(result).toEqual({ ok: false, reasonKey: 'errors.denied' });
    expect(await query('SELECT 1 FROM empirebot.permission_grant')).toEqual([]);
    expect(await revision()).toBe(at);
    await authorizer.close();
    expect(await audited()).toMatchObject([{ actor_id: MOD, outcome: 'denied', reason: 'denied' }]);
  });

  it.each([
    [
      'a grant',
      { grants: [grant] },
      {
        target_kind: 'role',
        target_id: MEMBERS,
        detail: { change: 'added', capability: 'lab.ban', effect: 'allow' },
      },
    ],
    [
      'a channel rule',
      {
        commandRules: [
          { commandKey: 'lab.ban', subjectType: 'channel', subjectId: CHANNEL, effect: 'deny', cooldownSeconds: null },
        ],
      },
      {
        target_kind: 'channel',
        target_id: CHANNEL,
        detail: { change: 'added', commandKey: 'lab.ban', effect: 'deny' },
      },
    ],
  ])('records what a refused escalation by %s named', async (_, set, row) => {
    // Its own, so that no earlier refusal of this actor is still being counted.
    const fresh = createAuthorizer(authorizerOptions);
    const service = createPermissionService({ pool: authorizerOptions.pool as never, authorizer: fresh, manifests });

    const request = { guildId: GUILD, revision: await revision(), set: { grants: [], commandRules: [], ...set } };
    expect(await service.replace({ ...request, staff: mod })).toEqual(denied);
    await fresh.close();

    expect(
      await query("SELECT target_kind, target_id, detail FROM empirebot.audit_event WHERE outcome = 'denied'"),
    ).toMatchObject([row]);
  });

  it.each([
    ['a grant to it', { grants: [{ ...grant, roleId: OTHER }] }, 'unknown_entry'],
    [
      'a rule of a command that takes none',
      {
        commandRules: [
          { commandKey: 'core.preferences', subjectType: 'role', subjectId: OTHER, effect: 'deny', cooldownSeconds: null },
        ],
      },
      'rule_not_allowed',
    ],
  ])('keeps no id nobody verified when %s is refused', async (_, set, code) => {
    // The id of a member, sent as that of a role.
    const fresh = createAuthorizer(authorizerOptions);
    const service = createPermissionService({ pool: authorizerOptions.pool as never, authorizer: fresh, manifests });

    const request = { guildId: GUILD, revision: await revision(), set: { grants: [], commandRules: [], ...set } };
    expect(await service.replace({ ...request, staff: owner })).toEqual({ ok: false, reasonKey: `errors.${code}` });
    await fresh.close();

    const recorded = await query("SELECT * FROM empirebot.audit_event WHERE outcome = 'denied'");
    expect(recorded).toMatchObject([{ actor_id: OWNER, reason: code, target_kind: null, target_id: null }]);
    expect(JSON.stringify(recorded[0]?.['detail'])).not.toContain(OTHER);
  });

  it('takes no role from what a panel actor sends along', async () => {
    // BOTS is above the actor and holds lab.ban.
    await query(`INSERT INTO empirebot.permission_grant VALUES (${GUILD}, ${BOTS}, 'lab.ban', 'allow')`);
    const held = { ...grant, roleId: BOTS };
    const panel = { actor: { kind: 'panel', userId: MOD }, interaction: { actorRoleIds: [BOTS] } } as const;
    const at = await revision();

    // @ts-expect-error a panel actor carries no interaction
    const result = await replace(panel, { grants: [held, grant] }, at);

    expect(result).toEqual(denied);
    expect(await revision()).toBe(at);
  });

  it('makes a writer wait for the one holding the revision, then refuses it', async () => {
    await query(`INSERT INTO empirebot.permission_revision (guild_id) VALUES (${GUILD}) ON CONFLICT DO NOTHING`);
    const at = await revision();
    const holder = await database.pool('postgres').connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM empirebot.permission_revision WHERE guild_id = $1 FOR UPDATE', [GUILD]);
      const writing = replace(owner, { grants: [grant] }, at);
      await vi.waitFor(async () => {
        const waiting = await query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        expect(waiting).toHaveLength(1);
      }, 4000);
      await holder.query('UPDATE empirebot.permission_revision SET revision = revision + 1 WHERE guild_id = $1', [
        GUILD,
      ]);
      await holder.query('COMMIT');

      expect(await writing).toEqual({ ok: false, reasonKey: 'errors.stale_revision' });
    } finally {
      // Nothing to undo after the commit above; after a failure it lets the writer go.
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('refuses who lacks the capability to manage them, and a body that is not a permission set', async () => {
    expect(await replace(stranger, {}, 0)).toEqual({ ok: false, reasonKey: 'errors.denied' });
    expect(await permissions.read({ guildId: GUILD, staff: stranger })).toMatchObject({ ok: false });
    const invalid = { ok: false, reasonKey: 'errors.invalid_input' };
    expect(await replace(owner, { grants: [grant, grant] }, 0)).toEqual(invalid);
    expect(await replace(owner, {}, 2_147_483_648)).toEqual(invalid);
  });

  it('rolls everything back when the audit row cannot be written', async () => {
    const at = await revision();
    await query('REVOKE INSERT (reason) ON empirebot.audit_event FROM empirebot_bot');
    try {
      await expect(replace(owner, { grants: [grant] }, at)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await query('GRANT INSERT (reason) ON empirebot.audit_event TO empirebot_bot');
    }

    expect(await query('SELECT 1 FROM empirebot.permission_grant')).toEqual([]);
    expect(await revision()).toBe(at);
  });
});

describe('blocking a member', () => {
  const grantBlock = () =>
    query(`INSERT INTO empirebot.permission_grant VALUES (${GUILD}, ${MODS}, 'core.members.block', 'allow')`);
  const block = (userId: string, staff = mod, more: object = {}) =>
    blocks.block({ guildId: GUILD, userId, reason: 'spam', staff, ...more });

  it('blocks until it expires or is removed, and records both', async () => {
    await grantBlock();
    await query('TRUNCATE empirebot.audit_event');

    expect(await block(OTHER)).toEqual({ ok: true });
    expect(await blocks.isBlocked({ guildId: GUILD, userId: OTHER })).toBe(true);
    await query("UPDATE empirebot.member_block SET expires_at = now() - interval '1 second'");
    expect(await blocks.isBlocked({ guildId: GUILD, userId: OTHER })).toBe(false);
    expect(await blocks.unblock({ guildId: GUILD, userId: OTHER, staff: mod })).toEqual({ ok: true });
    expect(await blocks.unblock({ guildId: GUILD, userId: OTHER, staff: mod })).toEqual({
      ok: false,
      reasonKey: 'errors.not_blocked',
    });
    const row = { actor_id: MOD, action: 'core.members.block', target_kind: 'member', target_id: OTHER };
    expect(await audited()).toMatchObject([{ ...row, reason: 'spam' }, row]);
  });

  it.each([
    ['themselves', MOD, 'errors.target_self'],
    ['the owner', OWNER, 'errors.target_owner'],
    ['the bot', BOT, 'errors.target_bot'],
  ])('is refused against %s', async (_, userId, reasonKey) => {
    await grantBlock();

    expect(await block(userId)).toEqual({ ok: false, reasonKey });
    expect(await query('SELECT 1 FROM empirebot.member_block')).toEqual([]);
  });

  it('is refused without the capability, without a reason or with a past expiry', async () => {
    expect(await block(OTHER)).toEqual({ ok: false, reasonKey: 'errors.denied' });
    const invalid = { ok: false, reasonKey: 'errors.invalid_input' };
    expect(await block(OTHER, owner, { reason: '  ' })).toEqual(invalid);
    expect(await block(OTHER, owner, { reason: 'x'.repeat(513) })).toEqual(invalid);
    expect(await block(OTHER, owner, { expiresAt: new Date(Date.now() - 1000) })).toEqual(invalid);
    expect(await block(OTHER, owner, { reason: 'a\u0000b' })).toEqual(invalid);
    expect(await block(OTHER, owner, { reason: 'a\tb' })).toEqual(invalid);
    expect(await block(OTHER, owner, { reason: 'a\r\nb' })).toEqual({ ok: true });
  });

  it('is refused, not a failure, for a reason with half of a character', async () => {
    const result = await block(OTHER, owner, { reason: 'a\ud800b' });

    expect(result).toEqual({ ok: false, reasonKey: 'errors.invalid_input' });
    expect(await query('SELECT 1 FROM empirebot.member_block')).toEqual([]);
  });

  it('is not lifted without the capability', async () => {
    await grantBlock();
    await block(OTHER);
    await query('DELETE FROM empirebot.permission_grant');

    expect(await blocks.unblock({ guildId: GUILD, userId: OTHER, staff: mod })).toEqual(denied);
    expect(await blocks.isBlocked({ guildId: GUILD, userId: OTHER })).toBe(true);
  });
});

describe('module switches, settings and language', () => {
  const switched = () => configuration.isModuleEnabled({ guildId: GUILD, moduleId: 'lab' });
  const turn = (staff: Staff, moduleId = 'lab', enabled = true) =>
    configuration.setModuleEnabled({ guildId: GUILD, moduleId, enabled, staff });
  const write = (revisionRead: number, value: object, staff = owner) =>
    configuration.writeSettings({ guildId: GUILD, moduleId: 'lab', revision: revisionRead, value, staff });
  const read = () => configuration.readSettings({ guildId: GUILD, moduleId: 'lab' });

  it('keeps a module off until staff turn it on, and the core always on', async () => {
    expect(await switched()).toBe(false);
    expect(await turn(mod)).toEqual({ ok: true });

    expect(await switched()).toBe(true);
    expect(await configuration.isModuleEnabled({ guildId: GUILD, moduleId: 'core' })).toBe(true);
    expect(await turn(owner, 'core', false)).toEqual({ ok: false, reasonKey: 'errors.unknown_module' });
    expect(await turn({ actor: { kind: 'member', userId: OTHER } })).toMatchObject({ ok: false });
    expect(await audited()).toMatchObject([{ actor_id: MOD, target_kind: 'module', target_id: 'lab' }]);
  });

  it('writes settings only over the revision that was read', async () => {
    expect(await read()).toEqual({ revision: 0, value: { limit: 3 } });
    expect(await write(0, { limit: 5 })).toEqual({ ok: true, revision: 1 });

    const stale = { ok: false, reasonKey: 'errors.stale_revision' };
    expect(await write(0, { limit: 6 })).toEqual(stale);
    expect(await write(1, { limit: 7 })).toEqual({ ok: true, revision: 2 });
    expect(await write(1, { limit: 8 })).toEqual(stale);
    expect(await write(2, { limit: 99 })).toEqual({ ok: false, reasonKey: 'errors.invalid_input' });
    expect(await write(2_147_483_648, { limit: 1 })).toEqual({ ok: false, reasonKey: 'errors.invalid_input' });
    expect(await write(2, { limit: 1 }, mod)).toEqual({ ok: false, reasonKey: 'errors.denied' });
    expect(await read()).toEqual({ revision: 2, value: { limit: 7 } });
    expect(await audited()).toHaveLength(2);
  });

  it('does not let who lacks the capability set the server language', async () => {
    const set = await configuration.setServerLocale({ guildId: GUILD, locale: 'pt-BR', staff: stranger });

    expect(set).toEqual(denied);
    expect(await query('SELECT 1 FROM empirebot.guild_setting')).toEqual([]);
  });

  it('upgrades old data, and fails rather than replace what does not validate', async () => {
    const stored = (version: number, data: string) =>
      query(
        `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data) VALUES ($1, 'lab', $2, $3)
         ON CONFLICT (guild_id, module_id) DO UPDATE SET schema_version = $2, data = $3`,
        [GUILD, version, data],
      );
    await stored(1, '{"max": 4}');
    expect(await read()).toEqual({ revision: 1, value: { limit: 4 } });

    await stored(2, '{"limit": 99}');
    await expect(read()).rejects.toBeInstanceOf(InvalidSettingsError);
    await stored(3, '{"limit": 1}');
    await expect(read()).rejects.toBeInstanceOf(InvalidSettingsError);
    // The upgrade of this one throws.
    const logged = vi.spyOn(logger, 'error');
    await stored(1, '{}');
    await expect(read()).rejects.toBeInstanceOf(InvalidSettingsError);
    expect(logged).toHaveBeenCalledWith('settings.invalid', expect.objectContaining({ module: 'lab' }));
    logged.mockRestore();
  });

  it('resolves a member by their choice over the language of the server, which staff set', async () => {
    const ask = () =>
      preferences.resolveLocale({ guildId: GUILD, userId: OTHER, userLocale: 'fr', guildLocale: 'en-US' });
    const set = await configuration.setServerLocale({ guildId: GUILD, locale: 'pt-BR', staff: owner });
    expect(set).toEqual({ ok: true });
    expect(await ask()).toEqual({ member: 'pt-BR', guild: 'pt-BR', gender: null });

    await preferences.save(GUILD, OTHER, { locale: 'en', gender: 'female' });
    expect(await ask()).toEqual({ member: 'en', guild: 'pt-BR', gender: 'female' });
    await preferences.save(GUILD, OTHER, { gender: null });
    expect(await preferences.read(GUILD, OTHER)).toEqual({ locale: 'en', gender: null });

    // Broken settings of the core must not silence the server.
    await query(`UPDATE empirebot.guild_setting SET data = '{"locale": "xx"}' WHERE module_id = 'core'`);
    expect(await ask()).toMatchObject({ guild: 'en' });
  });
});

describe('reading for a screen', () => {
  it('shows settings, permissions and modules only to who may change them', async () => {
    const at = await revision();
    await replace(owner, { grants: [grant] }, at);
    const subject = { kind: 'capability', key: 'lab.ban' } as const;
    const read = (staff: Staff) => ({
      settings: configuration.viewSettings({ guildId: GUILD, moduleId: 'lab', staff }),
      permissions: permissions.view({ guildId: GUILD, staff, subject }),
      modules: configuration.listModules({ guildId: GUILD, staff }),
    });

    for (const answer of Object.values(read(stranger))) expect(await answer).toEqual(denied);

    const allowed = read(owner);
    expect(await allowed.settings).toMatchObject({ ok: true, value: { limit: 3 } });
    expect(await allowed.permissions).toMatchObject({ ok: true, entries: [{ subjectId: MEMBERS, effect: 'allow' }] });
    expect(await allowed.modules).toMatchObject({ ok: true, modules: [{ moduleId: 'lab' }] });
  });

  it('neither lists nor turns on a module that only holds data about people', async () => {
    const withData = createConfigurationService({
      pool: database.pool('empirebot_bot'),
      authorize: authorizer.authorize,
      manifests: [...manifests, { id: 'quiet', data: NO_MEMBER_DATA }],
      logger,
    });

    expect(await withData.listModules({ guildId: GUILD, staff: owner })).toMatchObject({ modules: [{ moduleId: 'lab' }] });
    expect(await withData.setModuleEnabled({ guildId: GUILD, moduleId: 'quiet', enabled: true, staff: owner })).toEqual({
      ok: false,
      reasonKey: 'errors.unknown_module',
    });
  });

  it('does not write a menu choice for who may not', async () => {
    const edit = { list: 'role', effect: 'allow', ids: [MEMBERS] } as const;
    const subject = { kind: 'capability', key: 'lab.ban' } as const;

    const result = await permissions.edit({ guildId: GUILD, revision: await revision(), staff: stranger, subject, edit });

    expect(result).toEqual(denied);
    expect(await query('SELECT 1 FROM empirebot.permission_grant')).toEqual([]);
  });
});

describe('a change and its audit row are one transaction', () => {
  const at = { guildId: GUILD, staff: owner };
  const block = () => blocks.block({ ...at, userId: OTHER, reason: 'spam' });
  const writes: [string, string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ['block', 'member_block', async () => {}, block],
    ['unblock', 'member_block', block, () => blocks.unblock({ ...at, userId: OTHER })],
    [
      'setModuleEnabled',
      'guild_module',
      async () => {},
      () => configuration.setModuleEnabled({ ...at, moduleId: 'lab', enabled: false }),
    ],
    [
      'writeSettings',
      'guild_setting',
      async () => {},
      () => configuration.writeSettings({ ...at, moduleId: 'lab', revision: 0, value: { limit: 5 } }),
    ],
  ];

  it.each(writes)('for %s', async (_, table, arrange, act) => {
    await arrange();
    await query('TRUNCATE empirebot.audit_event');
    const rows = () => query(`SELECT * FROM empirebot.${table}`);
    const before = await rows();

    // The audit row cannot be written: the change does not stay.
    await query('REVOKE INSERT (reason) ON empirebot.audit_event FROM empirebot_bot');
    try {
      await expect(act()).rejects.toMatchObject({ code: '42501' });
    } finally {
      await query('GRANT INSERT (reason) ON empirebot.audit_event TO empirebot_bot');
    }
    expect(await rows()).toEqual(before);

    // The change fails at commit, after its audit row: the row does not stay either.
    await query(`
      CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE ''refused''; END';
      CREATE CONSTRAINT TRIGGER refuse_commit AFTER INSERT OR UPDATE OR DELETE ON empirebot.${table}
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.refuse()`);
    try {
      await expect(act()).rejects.toMatchObject({ code: 'P0001' });
    } finally {
      await query('DROP FUNCTION public.refuse() CASCADE');
    }
    expect(await rows()).toEqual(before);
    expect(await audited()).toEqual([]);
  });
});
