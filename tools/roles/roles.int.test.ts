// Which role may be given (docs/contracts/joining-roles.md), through the real authorize and write services, on a real
// PostgreSQL with the rights of bot and a fake Discord. It lives here because it joins the core, domain and modules.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type {
  AuthorizationRequest,
  CallResult,
  ChannelOverwrites,
  RoleTarget,
} from '../../packages/contracts/src/index.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createConfigurationService } from '../../packages/core/src/services/configuration.js';
import { createPermissionService } from '../../packages/core/src/services/permissions.js';
import type { Staff } from '../../packages/core/src/services/staff.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { exemptingManifest } from '../../packages/core/src/testkit/exempting.testkit.js';
import { createRoleService, type RoleServiceOptions } from '../../packages/domain/src/roles/service.js';
import { rolesManifest } from '../../packages/modules/src/roles/index.js';

// The length of a Discord id of today: what takes a shorter one only would pass with made-up ids.
const id = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const GUILD = id(1);
const OWNER = id(10);
const STAFF = id(11);
const JOINER = id(12);
const BOT = id(13);
const HOLDER = id(14);
const HELD = id(101);
const PRIVATE = id(102);
const PLAIN = id(103);
const MODS = id(104);
const BOTS = id(105);
const CHANNEL = id(500);
const SECRET = id(501);

const VIEW = 1n << 10n;
const SPEAK = VIEW | (1n << 11n);
const MANAGE_GUILD = 1n << 5n;
const MANAGE_ROLES = 1n << 28n;
/** A bit that Discord has no permission for yet. */
const UNKNOWN_BIT = 1n << 47n;

const manifests = [coreManifest, rolesManifest, exemptingManifest];
const owner: Staff = { actor: { kind: 'member', userId: OWNER } };
const staff: Staff = { actor: { kind: 'member', userId: STAFF } };
const logger = silentLogger();

let database: TestDatabase;
let authorizerOptions: Parameters<typeof createAuthorizer>[0];
let authorizer: ReturnType<typeof createAuthorizer>;
let configuration: ReturnType<typeof createConfigurationService>;
let permissions: ReturnType<typeof createPermissionService>;
/** What Discord answers for the channels of the server. */
let channels: () => Promise<readonly ChannelOverwrites[]>;

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

const allow = (subject: string, type: 'role' | 'member', bits = VIEW) => ({
  id: subject,
  type,
  allow: String(bits),
  deny: '0',
});
const deny = (subject: string, type: 'role' | 'member') => ({ id: subject, type, allow: '0', deny: String(VIEW) });
/** A channel that only who has the role PRIVATE sees, and whatever else is given. */
const secretChannel = (...more: ChannelOverwrites['overwrites']) => [
  { channelId: CHANNEL, overwrites: [] },
  { channelId: SECRET, overwrites: [deny(GUILD, 'role'), allow(PRIVATE, 'role'), ...more] },
];

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', $2)`, [GUILD, OWNER]);
  await query(
    `INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at)
     VALUES ($1, 'fresh', now(), now() + interval '1 hour')`,
    [GUILD],
  );
  for (const userId of [OWNER, STAFF, JOINER, BOT, HOLDER]) {
    await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [GUILD, userId]);
  }
  const pool = database.pool('empirebot_bot');
  authorizerOptions = {
    pool,
    manifests,
    requireTwoFactor: false,
    botUserId: () => BOT,
    channels: () => channels(),
    logger,
  };
  authorizer = createAuthorizer(authorizerOptions);
  configuration = createConfigurationService({ pool, authorize: authorizer.authorize, manifests, logger });
  permissions = createPermissionService({ pool, authorizer, manifests });
});

afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

beforeEach(async () => {
  for (const table of ['member_role', 'guild_role', 'guild_channel', 'permission_grant', 'guild_setting', 'guild_module']) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  await query('TRUNCATE empirebot.audit_event');
  const roles: [string, number, bigint][] = [
    [GUILD, 0, SPEAK],
    [HELD, 1, 0n],
    [PRIVATE, 2, 0n],
    [PLAIN, 3, 0n],
    [MODS, 6, SPEAK | MANAGE_GUILD | MANAGE_ROLES],
    [BOTS, 9, MANAGE_ROLES],
  ];
  for (const [roleId, position, bits] of roles) {
    await query(
      `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions) VALUES ($1, $2, 'r', $3, $4)`,
      [GUILD, roleId, position, String(bits)],
    );
  }
  for (const [userId, roleId] of [
    [STAFF, MODS],
    [BOT, BOTS],
    [HOLDER, HELD],
  ]) {
    await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, $3)', [
      GUILD,
      userId,
      roleId,
    ]);
  }
  await grant(MODS, 'roles.configure');
  await grant(MODS, 'roles.assign');
  channels = async () => [{ channelId: CHANNEL, overwrites: [] }];
});

const grant = (roleId: string, capability: string, effect = 'allow') =>
  query('INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, $3, $4)', [
    GUILD,
    roleId,
    capability,
    effect,
  ]);
const setPermissions = (roleId: string, bits: bigint) =>
  query('UPDATE empirebot.guild_role SET permissions = $2 WHERE role_id = $1', [roleId, String(bits)]);

const revisionOf = async (moduleId: string) =>
  Number(
    (await query('SELECT revision FROM empirebot.guild_setting WHERE module_id = $1', [moduleId]))[0]?.['revision'] ?? 0,
  );
async function save(moduleId: string, value: object, by = owner, confirmed = false) {
  const request = { guildId: GUILD, moduleId, value, staff: by, confirmed };
  return configuration.writeSettings({ ...request, revision: await revisionOf(moduleId) });
}
const offer = (joinRoleIds: string[], verificationRoleId: string | null = null, by = owner, confirmed = false) =>
  save('roles', { joinRoleIds, verificationRoleId }, by, confirmed);
const exempt = (exemptRoleIds: string[]) => save('guard', { exemptRoleIds });
const stored = async (moduleId: string) =>
  (await query('SELECT data FROM empirebot.guild_setting WHERE module_id = $1', [moduleId]))[0]?.['data'];

const refusal = (code: string) => ({ ok: false, reasonKey: `errors.${code}` });
const saved = { ok: true };

/** What authorize answers for a role change: null when allowed. */
async function answer(request: Omit<AuthorizationRequest, 'guildId'>) {
  const decision = await authorizer.authorize({ ...request, guildId: GUILD } as AuthorizationRequest);
  return decision.allowed ? null : decision.reasonKey.replace('errors.', '');
}
const asStaff = (capability: string, target: RoleTarget, userId = STAFF) =>
  answer({ actor: { kind: 'member', userId }, capability, target });
const asSystem = (origin: string, target: RoleTarget, capability = 'roles.assign') =>
  answer({ actor: { kind: 'system', origin }, capability, target });
const asMember = (userId: string, target: Omit<RoleTarget, 'userId'>) =>
  answer({ actor: { kind: 'member', userId }, public: true, command: 'roles.choose', target: { ...target, userId } });

describe('a role that opens a channel the staff member has less of', () => {
  beforeEach(() => {
    channels = async () => secretChannel();
  });
  const everyWay = async () => [
    (await offer([PRIVATE], null, staff)) as object,
    await asStaff('roles.configure', { roleId: PRIVATE, purpose: 'panel' }),
    await asStaff('roles.assign', { roleId: PRIVATE, userId: JOINER }),
  ];

  it('is refused in settings, for a panel and when given by hand, and the owner passes', async () => {
    expect(await everyWay()).toEqual([refusal('role_channel_access'), 'role_channel_access', 'role_channel_access']);
    expect(await stored('roles')).toBeUndefined();

    expect(await offer([PRIVATE])).toMatchObject(saved);
    expect(await asStaff('roles.assign', { roleId: PRIVATE, userId: JOINER }, OWNER)).toBeNull();
  });

  it('counts the overwrite of the staff member alone', async () => {
    channels = async () => secretChannel(allow(MODS, 'role'));
    expect(await asStaff('roles.assign', { roleId: PRIVATE, userId: JOINER })).toBeNull();

    channels = async () => secretChannel(allow(MODS, 'role'), deny(STAFF, 'member'));
    expect(await asStaff('roles.assign', { roleId: PRIVATE, userId: JOINER })).toBe('role_channel_access');
  });

  it('is refused while Discord cannot be asked', async () => {
    channels = async () => {
      throw new Error('unreachable');
    };
    expect(await asStaff('roles.assign', { roleId: PLAIN, userId: JOINER })).toBe('permissions_unavailable');

    const { pool, botUserId, requireTwoFactor, logger: log } = authorizerOptions;
    const blind = createAuthorizer({ pool, manifests, botUserId, requireTwoFactor, logger: log });
    const request = { guildId: GUILD, actor: staff.actor, capability: 'roles.assign' } as AuthorizationRequest;
    expect(await blind.authorize({ ...request, target: { roleId: PLAIN, userId: JOINER } } as never)).toEqual({
      allowed: false,
      reasonKey: 'errors.permissions_unavailable',
    });
    await blind.close();
  });
});

describe('a role that has power is never one that members get by themselves', () => {
  it.each([true, false])('refuses to offer an exempt role, the module enabled: %s', async (enabled) => {
    await configuration.setModuleEnabled({ guildId: GUILD, moduleId: 'guard', enabled, staff: owner });
    expect(await exempt([PLAIN])).toMatchObject(saved);

    expect(await offer([PLAIN])).toEqual(refusal('role_grants'));
    expect(await offer([], PLAIN)).toEqual(refusal('role_grants'));
    expect(await asStaff('roles.configure', { roleId: PLAIN, purpose: 'panel' }, OWNER)).toBe('role_grants');
    expect(await asSystem('roles.join', { roleId: PLAIN, userId: JOINER })).toBe('role_grants');
  });

  it('refuses to exempt an offered role, and names the setting', async () => {
    expect(await offer([PLAIN])).toMatchObject(saved);

    expect(await exempt([PLAIN])).toEqual({ ...refusal('role_self_given'), params: { setting: 'roles.joinRoleIds' } });
    expect(await stored('guard')).toBeUndefined();
  });

  it('lets one of the two through when both are saved at once', async () => {
    const results = await Promise.all([offer([PLAIN]), exempt([PLAIN])]);

    expect(results.map(({ ok }) => ok).sort()).toEqual([false, true]);
  });

  it('asks before a setting reaches a role that members hold', async () => {
    expect(await offer([HELD])).toEqual({
      ...refusal('confirm_role_settings'),
      params: { holders: 1, hidden: 0 },
    });
    expect(await stored('roles')).toBeUndefined();
    expect(await offer([HELD], null, owner, true)).toMatchObject(saved);
    // What was there already is not asked about again.
    expect(await offer([HELD], PLAIN)).toMatchObject(saved);
  });
});

describe('a role with a capability', () => {
  beforeEach(async () => {
    await grant(PLAIN, 'guard.configure');
  });
  const given = () => asStaff('roles.assign', { roleId: PLAIN, userId: JOINER });

  it('is never one that members get by themselves', async () => {
    expect(await offer([PLAIN])).toEqual(refusal('role_grants'));
    expect(await offer([], PLAIN)).toEqual(refusal('role_grants'));
    expect(await asStaff('roles.configure', { roleId: PLAIN, purpose: 'panel' }, OWNER)).toBe('role_grants');
    expect(await asSystem('roles.join', { roleId: PLAIN, userId: JOINER })).toBe('role_grants');
  });

  it('is given by hand only by who holds the capability', async () => {
    expect(await given()).toBe('role_grants');

    await grant(MODS, 'guard.configure');

    expect(await given()).toBeNull();
  });
});

describe('a power setting that cannot be read', () => {
  const unreadable = () =>
    query(
      `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data) VALUES ($1, 'guard', 1, '{}')`,
      [GUILD],
    );

  it('counts no role as without power, except for the owner', async () => {
    await unreadable();

    expect(await asStaff('roles.assign', { roleId: PLAIN, userId: JOINER })).toBe('permissions_unavailable');
    expect(await asSystem('roles.join', { roleId: PLAIN, userId: JOINER })).toBe('permissions_unavailable');
    expect(await offer([PLAIN])).toEqual(refusal('permissions_unavailable'));
    expect(await asStaff('roles.assign', { roleId: PLAIN, userId: JOINER }, OWNER)).toBeNull();
  });

  it('refuses a save also when it stops reading after the role was checked', async () => {
    const pool = database.pool('empirebot_bot');
    const authorize: typeof authorizer.authorize = async (request) => {
      const decision = await authorizer.authorize(request);
      if (request.target) await unreadable();
      return decision;
    };
    const late = createConfigurationService({ pool, authorize, manifests, logger });
    const value = { joinRoleIds: [PLAIN], verificationRoleId: null };

    const result = await late.writeSettings({ guildId: GUILD, moduleId: 'roles', revision: 0, value, staff: owner });

    expect(result).toEqual(refusal('permissions_unavailable'));
    expect(await stored('roles')).toBeUndefined();
  });
});

describe('what a save names', () => {
  it('is never one role in two uses', async () => {
    expect(await offer([PLAIN], PLAIN)).toEqual(refusal('invalid_input'));
    expect(await save('guard', { exemptRoleIds: [PLAIN], pickRoleIds: [PLAIN] })).toEqual(refusal('role_grants'));
    expect([await stored('roles'), await stored('guard')]).toEqual([undefined, undefined]);
  });

  it('is stale when it names a revision other than the one it is compared with', async () => {
    await offer([PLAIN]);
    const pool = database.pool('empirebot_bot');
    // Another save takes the role out while this one is being checked.
    const authorize: typeof authorizer.authorize = async (request) => {
      if (request.target) await offer([]);
      return authorizer.authorize(request);
    };
    const racing = createConfigurationService({ pool, authorize, manifests, logger });
    const value = { joinRoleIds: [PLAIN, PRIVATE], verificationRoleId: null };
    const revision = (await revisionOf('roles')) + 1;

    const result = await racing.writeSettings({ guildId: GUILD, moduleId: 'roles', revision, value, staff: owner });

    expect(result).toEqual(refusal('stale_revision'));
    expect(await stored('roles')).toMatchObject({ joinRoleIds: [PLAIN] });
  });
});

describe('@everyone, which every member present holds', () => {
  beforeEach(async () => {
    await query('INSERT INTO empirebot.member (guild_id, user_id, left_at) VALUES ($1, $2, now()) ON CONFLICT DO NOTHING', [
      GUILD,
      id(15),
    ]);
  });

  it('asks before it is exempted by a setting', async () => {
    expect(await exempt([GUILD])).toEqual({ ...refusal('confirm_role_settings'), params: { holders: 5, hidden: 0 } });
    expect(await stored('guard')).toBeUndefined();
  });

  it('asks before it is given a capability', async () => {
    const read = await permissions.read({ guildId: GUILD, staff: owner });
    if (!read.ok) throw new Error(read.reasonKey);
    const subject = { kind: 'capability', key: 'guard.configure' } as const;
    const edit = { list: 'role', effect: 'allow', ids: [GUILD] } as const;

    const result = await permissions.edit({ guildId: GUILD, revision: read.revision, staff: owner, subject, edit });

    expect(result).toEqual({ ...refusal('confirm_role_held'), held: [{ roleId: GUILD, count: 5 }] });
  });
});

describe('what members get by themselves', () => {
  it('has no permission that Discord gives no name yet', async () => {
    await setPermissions(PLAIN, UNKNOWN_BIT);

    expect(await offer([PLAIN])).toEqual(refusal('role_permissions'));
    expect(await offer([], PLAIN)).toEqual(refusal('role_permissions'));
    expect(await asStaff('roles.configure', { roleId: PLAIN, purpose: 'panel' }, OWNER)).toBe('role_permissions');
  });

  it('says so when channels are hidden from the bot, and writes it on the record', async () => {
    await query(
      `INSERT INTO empirebot.guild_channel (guild_id, channel_id, type, position, hidden) VALUES ($1, $2, 0, 0, true)`,
      [GUILD, SECRET],
    );

    expect(await offer([PLAIN])).toEqual({ ...refusal('confirm_role_settings'), params: { holders: 0, hidden: 1 } });
    expect(await offer([PLAIN], null, owner, true)).toMatchObject(saved);

    const rows = await query(`SELECT detail FROM empirebot.audit_event WHERE actor_kind = 'member'`);
    expect(rows).toMatchObject([{ detail: { hiddenChannels: 1 } }]);
  });
});

describe('the two origins that change a role', () => {
  it.each<[string, string, Record<string, unknown>, string?]>([
    ['the join removing', 'roles.join', { change: 'remove' }],
    ['the expiry adding', 'roles.expiry', { change: 'add' }],
    ['the expiry with no change named, which adds', 'roles.expiry', {}],
    ['the join with another capability', 'roles.join', {}, 'guard.configure'],
    ['the join with no member named', 'roles.join', { userId: undefined }],
  ])('refuses %s', async (_, origin, target, capability) => {
    const named = { roleId: PLAIN, userId: JOINER, ...target } as RoleTarget;

    expect(await asSystem(origin, named, capability)).toBe('denied');
  });

  it('adds on join, and takes a role at its end from anyone, whatever it carries', async () => {
    expect(await asSystem('roles.join', { roleId: PLAIN, userId: JOINER })).toBeNull();

    await setPermissions(PLAIN, MANAGE_ROLES);
    await grant(PLAIN, 'guard.configure', 'deny');

    expect(await asSystem('roles.expiry', { roleId: PLAIN, userId: OWNER, change: 'remove' })).toBeNull();
  });

  it('does not let a member take off a role that keeps them from something', async () => {
    const off = () => asMember(JOINER, { roleId: PLAIN, change: 'remove', purpose: 'panel' });
    expect(await off()).toBeNull();

    await grant(PLAIN, 'guard.configure', 'deny');

    expect(await off()).toBe('role_restricts');
    // Nor is such a role offered in a panel.
    expect(await asStaff('roles.configure', { roleId: PLAIN, purpose: 'panel' }, OWNER)).toBe('role_restricts');
  });

  it('changes nothing but a role', async () => {
    expect(await asSystem('roles.join', { userId: JOINER } as RoleTarget)).toBe('denied');
  });
});

describe('/bot permissions and a role that members get by themselves', () => {
  const view = async (capability: string, ids: string[], effect: 'allow' | 'deny', using = permissions) => {
    const read = await using.read({ guildId: GUILD, staff: owner });
    if (!read.ok) throw new Error(read.reasonKey);
    const subject = { kind: 'capability', key: capability } as const;
    const edit = { list: 'role', effect, ids } as const;
    return { guildId: GUILD, revision: read.revision, staff: owner, subject, edit };
  };
  const edit = async (capability: string, ids: string[], effect: 'allow' | 'deny' = 'allow', confirmed = false) =>
    permissions.edit({ ...(await view(capability, ids, effect)), confirmed });

  it('refuses it a capability, naming the setting, and records the role', async () => {
    await offer([PLAIN]);
    // Its own, so that no earlier refusal of this actor is still being counted.
    const fresh = createAuthorizer(authorizerOptions);
    const pool = database.pool('empirebot_bot');
    const service = createPermissionService({ pool, authorizer: fresh, manifests });

    const result = await service.edit(await view('guard.configure', [PLAIN], 'allow', service));

    expect(result).toEqual({ ...refusal('role_self_given'), params: { setting: 'roles.joinRoleIds' } });
    await fresh.close();
    expect(await query(`SELECT target_kind, target_id, outcome FROM empirebot.audit_event WHERE outcome = 'denied'`))
      .toEqual([{ target_kind: 'role', target_id: PLAIN, outcome: 'denied' }]);
  });

  it('takes a deny, a removal and what was there, whatever the settings say', async () => {
    await offer([PLAIN]);
    expect(await edit('guard.configure', [PLAIN], 'deny')).toMatchObject(saved);
    // A deny turned into an allow gives, so it is refused.
    expect(await edit('guard.configure', [PLAIN])).toMatchObject({ reasonKey: 'errors.role_self_given' });

    // Both at once on the role, as only a write before the setting could leave it: the owner takes the allow off.
    await grant(PLAIN, 'roles.configure');
    expect(await edit('roles.configure', [MODS])).toMatchObject(saved);
  });

  it('is not blocked by settings that do not read', async () => {
    await query(
      `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data) VALUES ($1, 'roles', 1, '{}')`,
      [GUILD],
    );

    expect(await edit('guard.configure', [PLAIN])).toMatchObject(saved);
  });

  it('asks before members who hold a role get a capability with it', async () => {
    expect(await edit('guard.configure', [HELD])).toEqual({
      ...refusal('confirm_role_held'),
      held: [{ roleId: HELD, count: 1 }],
    });
    expect(await edit('guard.configure', [HELD], 'allow', true)).toMatchObject(saved);
  });

  it('lets one of a grant and a setting through when both arrive at once', async () => {
    const request = await view('guard.configure', [PLAIN], 'allow');

    const results = await Promise.all([permissions.edit(request), offer([PLAIN])]);

    expect(results.map(({ ok }) => ok).sort()).toEqual([false, true]);
  });
});

describe('the role service', () => {
  let added: [string, string, string][];
  let told: unknown[];
  let result: (signal: AbortSignal) => Promise<CallResult>;
  let delivered: boolean;
  let time: number;

  beforeEach(async () => {
    added = [];
    told = [];
    result = async () => 'done';
    delivered = true;
    time = 0;
    await configuration.setModuleEnabled({ guildId: GUILD, moduleId: 'roles', enabled: true, staff: owner });
    await offer([PLAIN], PRIVATE);
  });

  const service = (options: Partial<RoleServiceOptions> = {}) =>
    createRoleService({
      authorizer,
      configuration,
      logger,
      now: () => time,
      pending: async () => false,
      botMayGive: async () => true,
      port: {
        member: async () => ({ roleIds: [], timedOutUntil: null }),
        removeRole: async () => 'done',
        addRole: async (person, roleId, { reason, signal }) => {
          added.push([person.userId, roleId, reason]);
          return result(signal);
        },
      },
      alerts: {
        tell: async (_, line) => {
          told.push(line);
          return delivered;
        },
      },
      ...options,
    });
  const person = { guildId: GUILD, userId: JOINER };
  const join = (on = service(), roleId = PLAIN) => on.join(person, roleId);
  const verify = (on = service()) =>
    on.verify({ ...person, channelId: CHANNEL, interaction: { actorRoleIds: [] } });

  it('gives a join role on join and the verification role on request, and no other', async () => {
    expect(await join()).toEqual(saved);
    expect(await verify()).toEqual(saved);
    expect(await join(service(), PRIVATE)).toEqual(refusal('role_not_offered'));

    expect(added).toEqual([
      [JOINER, PLAIN, 'on join'],
      [JOINER, PRIVATE, 'verification'],
    ]);
    await offer([PLAIN]);
    expect(await verify()).toEqual(refusal('role_not_offered'));
  });

  it('gives nothing while the module is off', async () => {
    await configuration.setModuleEnabled({ guildId: GUILD, moduleId: 'roles', enabled: false, staff: owner });

    expect([await join(), await verify(), added]).toEqual([
      refusal('module_disabled'),
      refusal('module_disabled'),
      [],
    ]);
  });

  it.each<[string, string, (signal: AbortSignal) => Promise<CallResult>]>([
    // After a refused call none is made for a while: whoever joins waits.
    ['is refused', 'permissions_unavailable', async () => 'refused'],
    ['throws', 'role_not_given', () => Promise.reject(new Error('down'))],
    ['never answers', 'role_not_given', (signal) => new Promise((done) => signal.addEventListener('abort', () => done('unknown')))],
  ])('does not give the role when the call %s (%s)', async (_, reason, call) => {
    result = call;

    expect(await join(service({ callLimitMs: 20 }))).toEqual(refusal(reason));
  });

  it('tells staff once that a configured role became unsafe, and tries again until it arrives', async () => {
    await setPermissions(PLAIN, MANAGE_ROLES);
    const one = service();
    delivered = false;

    expect(await join(one)).toEqual(refusal('role_permissions'));
    await join(one);
    expect(told).toHaveLength(1);
    delivered = true;
    time += 11 * 60_000;
    await join(one);
    time += 11 * 60_000;
    await join(one);

    expect(told).toEqual(Array(2).fill({ key: 'roles.alerts.unsafe', params: { role: PLAIN } }));
    expect(added).toEqual([]);

    // Never given again, there is nothing new to say, however long it lasts.
    time += 25 * 60 * 60_000;
    await join(one);
    expect(told).toHaveLength(2);

    // Fixed, given again, and unsafe once more: that is news.
    await setPermissions(PLAIN, 0n);
    await join(one);
    await setPermissions(PLAIN, MANAGE_ROLES);
    await join(one);

    expect(told).toHaveLength(3);
  });

  it('tells once a day while members who have and lack what the role gained take turns', async () => {
    const ATTACH_FILES = 1n << 15n;
    await setPermissions(PRIVATE, ATTACH_FILES);
    await setPermissions(HELD, ATTACH_FILES);
    const one = service();
    const has = () =>
      one.verify({ guildId: GUILD, userId: HOLDER, channelId: CHANNEL, interaction: { actorRoleIds: [HELD] } });
    const lacks = () => verify(one);

    // Clicks at the same moment, then one after the other.
    await Promise.all([lacks(), has(), lacks(), has(), lacks()]);
    expect(await lacks()).toEqual(refusal('role_permissions'));
    expect(await has()).toEqual(saved);
    await lacks();
    expect(told).toHaveLength(1);

    time += 24 * 60 * 60_000;
    await has();
    await lacks();
    expect(told).toHaveLength(2);
  });
});

// Last: it leaves a second server behind.
describe('requests that share one read of the channels', () => {
  const OTHER = id(2);

  it('read them again for another server', async () => {
    await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'h', $2)`, [OTHER, OWNER]);
    await query(
      `INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at)
       VALUES ($1, 'fresh', now(), now() + interval '1 hour')`,
      [OTHER],
    );
    await query('INSERT INTO empirebot.member (guild_id, user_id) SELECT $1, user_id FROM empirebot.member WHERE guild_id = $2', [OTHER, GUILD]);
    await query(
      `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions, managed)
       SELECT $1, CASE WHEN role_id = $2 THEN $1 ELSE role_id END, name, position, permissions, managed
         FROM empirebot.guild_role WHERE guild_id = $2`,
      [OTHER, GUILD],
    );
    await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) SELECT $1, user_id, role_id FROM empirebot.member_role WHERE guild_id = $2', [OTHER, GUILD]);
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
       SELECT $1, role_id, capability, effect FROM empirebot.permission_grant WHERE guild_id = $2`,
      [OTHER, GUILD],
    );
    let reads = 0;
    channels = async () => {
      reads += 1;
      return secretChannel();
    };
    const batch = {};
    const change = (guildId: string) =>
      authorizer.authorize({
        guildId,
        batch,
        actor: { kind: 'member', userId: STAFF },
        capability: 'roles.assign',
        target: { roleId: PLAIN, userId: JOINER },
      });

    expect([await change(GUILD), await change(GUILD), await change(OTHER)]).toEqual(Array(3).fill({ allowed: true }));
    expect(reads).toBe(2);
  });
});
