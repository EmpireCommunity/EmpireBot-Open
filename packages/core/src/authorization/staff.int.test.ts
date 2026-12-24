// Who the verification page records, on a real PostgreSQL with the rights of web.
import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { NO_MEMBER_DATA } from '@empirecommunity/bot-contracts';
import { recordStaffVerification, removeStaffVerification } from '@empirecommunity/bot-db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { coreManifest } from '../manifest.js';
import { createTestDatabase, runMigrate, type TestDatabase, type TestRole } from '../testkit/database.testkit.js';
import { holdsStaffCapability } from './staff.js';

const HERE = '1';
const THERE = '2';
const PERSON = '10';
const OWNER = '90';
const ROLE = '5';
const OTHER_ROLE = '6';
const MANAGE_GUILD = String(1n << 5n);
const ADMINISTRATOR = String(1n << 3n);

const lab: ModuleManifest = {
  id: 'lab',
  data: NO_MEMBER_DATA,
  capabilities: [
    { key: 'lab.manage', sensitive: true },
    { key: 'lab.view', sensitive: false },
  ],
};
const manifests = [coreManifest, lab];

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
});
afterAll(() => database.drop());

const run = async (role: TestRole, sql: string, values: unknown[] = []) =>
  (await database.pool(role).query(sql, values)).rows as Record<string, unknown>[];
const owner = (sql: string, values: unknown[] = []) => run('postgres', sql, values);

const holding = (userId = PERSON) =>
  holdsStaffCapability({ pool: database.pool('empirebot_web'), manifests }, userId);

async function server(guildId: string, permissions = '0') {
  await owner(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', $2)`, [guildId, OWNER]);
  await owner(
    `INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at) VALUES ($1, 'fresh', now(), now())`,
    [guildId],
  );
  for (const [roleId, bits] of [
    [guildId, permissions],
    [ROLE, '0'],
    [OTHER_ROLE, '0'],
  ]) {
    await owner(
      `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions) VALUES ($1, $2, 'r', 1, $3)`,
      [guildId, roleId, bits],
    );
  }
}

async function join(guildId: string, userId = PERSON, roles: string[] = [ROLE]) {
  await owner('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [guildId, userId]);
  for (const roleId of roles) {
    await owner('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, $3)', [
      guildId,
      userId,
      roleId,
    ]);
  }
}

const grant = (guildId: string, roleId: string, capability: string, effect = 'allow') =>
  owner('INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES ($1, $2, $3, $4)', [
    guildId,
    roleId,
    capability,
    effect,
  ]);

const permissionsOf = (roleId: string, permissions: string) =>
  owner('UPDATE empirebot.guild_role SET permissions = $2 WHERE role_id = $1', [roleId, permissions]);

const goStale = (guildId: string) =>
  owner(`UPDATE empirebot.guild_sync SET heartbeat_at = now() - interval '61 seconds' WHERE guild_id = $1`, [guildId]);

beforeEach(async () => {
  for (const table of ['permission_grant', 'member', 'guild_sync', 'guild_role', 'staff_verification']) {
    await owner(`DELETE FROM empirebot.${table}`);
  }
  await owner('DELETE FROM empirebot.guild');
  await server(HERE);
});

describe('who holds a staff capability', () => {
  it('is the owner of a server, with no role at all', async () => {
    await join(HERE, OWNER, []);

    expect(await holding(OWNER)).toBe('held');
  });

  it.each([['lab.manage'], ['core.panel.access']])('is a role granted %s, @everyone included', async (capability) => {
    await join(HERE);
    expect(await holding()).toBe('not_held');

    await grant(HERE, ROLE, capability);
    expect(await holding()).toBe('held');

    await owner('DELETE FROM empirebot.permission_grant');
    await grant(HERE, HERE, capability);
    expect(await holding()).toBe('held');
  });

  it('is not a role granted a capability that is not sensitive, or that no installed module declares', async () => {
    await join(HERE);
    await grant(HERE, ROLE, 'lab.view');
    await grant(HERE, ROLE, 'gone.manage');

    expect(await holding()).toBe('not_held');
  });

  it('is not someone a deny reaches, whatever another role allows', async () => {
    await join(HERE, PERSON, [ROLE, OTHER_ROLE]);
    await grant(HERE, ROLE, 'lab.manage');
    await grant(HERE, OTHER_ROLE, 'lab.manage', 'deny');

    expect(await holding()).toBe('not_held');
  });

  it.each([
    ['Manage Server', MANAGE_GUILD],
    ['Administrator', ADMINISTRATOR],
  ])('is %s, which holds the setup capabilities', async (_, bits) => {
    await join(HERE);
    await permissionsOf(ROLE, bits);

    expect(await holding()).toBe('held');
  });

  it('is nobody who left, and nobody in a server the bot left', async () => {
    await join(HERE);
    await grant(HERE, ROLE, 'lab.manage');
    await owner('UPDATE empirebot.member SET left_at = now()');
    expect(await holding()).toBe('not_held');

    await owner('UPDATE empirebot.member SET left_at = NULL');
    await owner('UPDATE empirebot.guild SET left_at = now()');
    expect(await holding()).toBe('not_held');
  });

  it('is nobody by the grants or the roles of another server', async () => {
    await server(THERE, MANAGE_GUILD);
    await join(HERE);
    await grant(THERE, ROLE, 'lab.manage');

    expect(await holding()).toBe('not_held');
  });
});

describe('a server that is not fresh', () => {
  beforeEach(async () => {
    await join(HERE);
    await grant(HERE, ROLE, 'lab.manage');
  });

  it('makes nobody eligible: try later', async () => {
    await goStale(HERE);

    expect(await holding()).toBe('try_later');
    // The same for who it does not list: the answer says nothing about any server.
    expect(await holding('11')).toBe('try_later');
  });

  it('is so without a synchronization, too', async () => {
    await owner('DELETE FROM empirebot.guild_sync');

    expect(await holding()).toBe('try_later');
  });

  it('does not stand in the way of a fresh one that qualifies', async () => {
    await server(THERE);
    await goStale(THERE);

    expect(await holding()).toBe('held');
    expect(await holding('11')).toBe('try_later');
  });

  it('does not count when the bot has left it', async () => {
    await goStale(HERE);
    await owner('UPDATE empirebot.guild SET left_at = now()');

    expect(await holding()).toBe('not_held');
  });
});

describe('the record', () => {
  const rows = () => owner('SELECT user_id, verified_at FROM empirebot.staff_verification ORDER BY user_id');
  const web = () => database.pool('empirebot_web');

  it('is dated by the database, renewed in place and removed, of one person only', async () => {
    await owner(`INSERT INTO empirebot.staff_verification VALUES ($1, now() - interval '20 days'), (11, now())`, [
      PERSON,
    ]);

    await recordStaffVerification(web(), PERSON);

    const [mine, other] = await rows();
    expect(mine?.['user_id']).toBe(PERSON);
    expect(Date.now() - (mine?.['verified_at'] as Date).getTime()).toBeLessThan(60_000);

    await removeStaffVerification(web(), PERSON);
    expect(await rows()).toEqual([other]);
  });

  it('keeps the old one when a renewal fails', async () => {
    await owner(`INSERT INTO empirebot.staff_verification VALUES ($1, now() - interval '20 days')`, [PERSON]);
    const before = await rows();
    await owner(`CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql
                   AS $f$ BEGIN RAISE EXCEPTION 'no' USING ERRCODE = 'check_violation'; END $f$`);
    await owner(`CREATE TRIGGER refuse BEFORE INSERT ON empirebot.staff_verification
                   FOR EACH ROW EXECUTE FUNCTION public.refuse()`);
    try {
      await expect(recordStaffVerification(web(), PERSON)).rejects.toMatchObject({ code: '23514' });
    } finally {
      await owner('DROP TRIGGER refuse ON empirebot.staff_verification; DROP FUNCTION public.refuse()');
    }

    expect(await rows()).toEqual(before);
  });

  it.each([
    ['a date of its own', `INSERT INTO empirebot.staff_verification (user_id, verified_at) VALUES (10, now())`],
    ['a row with every column', `INSERT INTO empirebot.staff_verification VALUES (10, now())`],
    ['a change of a date', 'UPDATE empirebot.staff_verification SET verified_at = now()'],
  ])('cannot be given %s by web', async (_, sql) => {
    await expect(run('empirebot_web', sql)).rejects.toMatchObject({ code: '42501' });
  });

  it.each([[''], ['1 OR true']])('is not written for what is not an id: %j', async (userId) => {
    await expect(recordStaffVerification(web(), userId)).rejects.toThrow('does not name one member');
    await expect(removeStaffVerification(web(), userId)).rejects.toThrow('does not name one member');
  });
});

describe('the rights of web until the panel is built', () => {
  it.each([
    'guild_channel',
    'audit_event',
    'guild_module',
    'guild_setting',
    'command_rule',
    'guild_alert_channel',
    'permission_revision',
    'change_notice',
    'member_block',
    'privacy_request',
    'deletion_tombstone',
  ])('refuse it any read of %s', async (table) => {
    await expect(run('empirebot_web', `SELECT * FROM empirebot.${table}`)).rejects.toMatchObject({ code: '42501' });
  });

  it.each([
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect) VALUES (1, 5, 'core.setup', 'allow')`,
    `UPDATE empirebot.permission_grant SET effect = 'allow'`,
    'DELETE FROM empirebot.permission_grant',
    `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, effect)
     VALUES (1, 'lab.a', 'role', 5, 'allow')`,
    `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled) VALUES (1, 'lab', true)`,
    `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data) VALUES (1, 'lab', 1, '{}')`,
    'INSERT INTO empirebot.permission_revision (guild_id) VALUES (1)',
    `INSERT INTO empirebot.audit_event (guild_id, actor_kind, action, outcome) VALUES (1, 'member', 'a.b', 'success')`,
    'UPDATE empirebot.member SET locale = NULL',
    'DELETE FROM empirebot.guild',
  ])('refuse it %s', async (sql) => {
    await expect(run('empirebot_web', sql)).rejects.toMatchObject({ code: '42501' });
  });
});
