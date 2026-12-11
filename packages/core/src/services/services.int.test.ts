// The write services against a real PostgreSQL, with the rights of bot and the real permission check.
import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  capabilities: [
    { key: 'lab.ban', sensitive: false },
    { key: 'lab.configure', sensitive: false },
  ],
  commands: [{ key: 'lab.ban', capability: 'lab.ban' }],
  settings: {
    version: 2,
    schema: z.object({ limit: z.number().int().max(10) }),
    defaults: { limit: 3 },
    upgrade: (data) => ({ limit: (data as { max: number }).max }),
    capability: 'lab.configure',
  },
};
const manifests = [coreManifest, lab];

const owner: Staff = { actor: { kind: 'member', userId: OWNER } };
const mod: Staff = { actor: { kind: 'member', userId: MOD } };

let database: TestDatabase;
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
  const logger = silentLogger();
  authorizer = createAuthorizer({ pool, manifests, requireTwoFactor: false, botUserId: () => BOT, logger });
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

  it('refuses who lacks the capability to manage them, and a body that is not a permission set', async () => {
    const stranger: Staff = { actor: { kind: 'member', userId: OTHER } };

    expect(await replace(stranger, {}, 0)).toEqual({ ok: false, reasonKey: 'errors.denied' });
    expect(await permissions.read({ guildId: GUILD, staff: stranger })).toMatchObject({ ok: false });
    expect(await replace(owner, { grants: [grant, grant] }, 0)).toEqual({
      ok: false,
      reasonKey: 'errors.invalid_input',
    });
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
    expect(await write(2, { limit: 1 }, mod)).toEqual({ ok: false, reasonKey: 'errors.denied' });
    expect(await read()).toEqual({ revision: 2, value: { limit: 7 } });
    expect(await audited()).toHaveLength(2);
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
