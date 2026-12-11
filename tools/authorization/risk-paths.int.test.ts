// Risk paths of the permission check on a real PostgreSQL with the rights of bot: what reading facts alone cannot show.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';

const GUILD = '1000';
const OWNER = '10';
const STAFF = '11';
const HIGHER = '12';
const GONE = '13';
const ADMIN = '14';
const BOT = '15';
const CHANNEL = '20';
const role = (roleId: string, position: number, permissions = '0') => ({
  roleId,
  name: 'r',
  position,
  permissions,
  managed: false,
});
const member = (userId: string, ...roleIds: string[]) => ({ userId, joinedAt: null, roleIds });

let database: TestDatabase;
let authorizer: ReturnType<typeof createAuthorizer>;

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  const pool = database.pool('empirebot_bot');
  const store = createMirrorStore(pool);
  await store.saveGuild({
    guildId: GUILD,
    name: 's',
    ownerId: OWNER,
    joinedAt: null,
    roles: [role(GUILD, 0), role('100', 2), role('101', 5), role('102', 3, '8'), role('103', 9)],
    channels: [{ channelId: CHANNEL, parentId: null, type: 0, position: 0, name: 'c', overwrites: [] }],
  });
  await store.saveMemberList(GUILD, [
    member(OWNER),
    member(STAFF, '100'),
    member(HIGHER, '101'),
    member(GONE),
    member(ADMIN, '102'),
    member(BOT, '103'),
  ]);
  await store.removeMember(GUILD, GONE);
  const root = database.pool('postgres');
  await root.query(
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $1, 'core.audit.read', 'allow')`,
    [GUILD],
  );
  await root.query(
    `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, effect)
     VALUES ($1, 'core.data.export', 'channel', $2, 'deny'), ($1, 'x.other', 'channel', $2, 'deny')`,
    [GUILD, CHANNEL],
  );
  authorizer = createAuthorizer({
    pool,
    manifests: [coreManifest],
    requireTwoFactor: true,
    botUserId: () => BOT,
    logger: silentLogger(),
  });
});

afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

const panel = (userId: string, capability: string, more: object = {}) =>
  authorizer.authorize({ actor: { kind: 'panel', userId }, guildId: GUILD, capability, ...more });
const says = (reason: string) => ({ allowed: false, reasonKey: `errors.${reason}` });

describe('risk paths of the permission check', () => {
  it('reads the roles of the target from the mirror', async () => {
    expect(await panel(STAFF, 'core.audit.read', { target: { userId: HIGHER } })).toEqual(says('target_above_you'));
  });

  it('does not count a member who left, even with a grant to @everyone', async () => {
    expect(await panel(STAFF, 'core.audit.read')).toEqual({ allowed: true });
    expect(await panel(GONE, 'core.audit.read')).toEqual(says('denied'));
  });

  it.each(['core.members.block', 'core.permissions.manage'])('asks the owner for two-factor on %s', async (key) => {
    expect(await panel(OWNER, key)).toEqual(says('two_factor_required'));
  });

  it('gives an administrator setup and not blocking', async () => {
    expect(await panel(ADMIN, 'core.setup')).toEqual({ allowed: true });
    expect(await panel(ADMIN, 'core.members.block')).toEqual(says('denied'));
  });

  it('takes no command rule for member data commands', async () => {
    const ask = (command: string) =>
      authorizer.authorize({
        actor: { kind: 'member', userId: STAFF },
        interaction: { actorRoleIds: ['100'] },
        guildId: GUILD,
        channelId: CHANNEL,
        public: true,
        command,
      });
    expect(await ask('x.other')).toEqual(says('channel_not_allowed'));
    expect(await ask('core.data.export')).toEqual({ allowed: true });
  });
});

describe('a command rule row', () => {
  const insert = (effect: string | null, cooldown: number | null) =>
    database.pool('postgres').query(
      `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, effect, cooldown_seconds)
       VALUES ($1, 'x.row', 'role', $1, $2, $3)`,
      [GUILD, effect, cooldown],
    );

  it('says something: an effect or a cooldown', async () => {
    await expect(insert(null, null)).rejects.toMatchObject({ constraint: 'command_rule_says_something' });
    await expect(insert(null, 5)).resolves.toMatchObject({ rowCount: 1 });
  });
});
