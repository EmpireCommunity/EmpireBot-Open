// Staff suspension against a real PostgreSQL with the rights of bot: what authorize refuses, who may lift it, and what
// is kept of it.
import { NO_MEMBER_DATA, type ModuleManifest, type ExportSection } from '@empirecommunity/bot-contracts';
import { purgeByAge, transaction } from '@empirecommunity/bot-db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createAuthorizer } from '../authorization/authorizer.js';
import { coreData } from '../data/core-data.js';
import { coreManifest } from '../manifest.js';
import { createTestDatabase, runMigrate, silentLogger, type TestDatabase } from '../testkit/database.testkit.js';
import type { Staff } from './staff.js';
import { createSuspensionService, type SuspensionService } from './suspensions.js';

const HERE = '1';
const THERE = '2';
const OWNER = '10';
const MOD = '11';
const ADMIN = '12';
const ROLE = '100';

const lab: ModuleManifest = {
  id: 'lab',
  data: NO_MEMBER_DATA,
  capabilities: [
    { key: 'lab.manage', sensitive: true },
    { key: 'lab.view', sensitive: false },
  ],
};
const manifests = [coreManifest, lab];
const staff = (userId: string): Staff => ({ actor: { kind: 'member', userId } });

let database: TestDatabase;
let authorizer: ReturnType<typeof createAuthorizer>;
let suspensions: SuspensionService;

const query = async (sql: string, values: unknown[] = []) =>
  (await database.pool('postgres').query(sql, values)).rows as Record<string, unknown>[];
const rows = () =>
  query('SELECT guild_id, user_id, lifted_by, lifted_at IS NOT NULL AS lifted FROM empirebot.staff_suspension ORDER BY 1, 2');
const suspend = (userId: string, guildId = HERE, suspends = true) =>
  query('INSERT INTO empirebot.staff_suspension (guild_id, user_id, suspends) VALUES ($1, $2, $3)', [
    guildId,
    userId,
    suspends,
  ]);
const may = async (userId: string, capability: string, guildId = HERE) =>
  authorizer.authorize({ actor: { kind: 'panel', userId }, guildId, capability });
const refused = { allowed: false, reasonKey: 'errors.actor_suspended' };

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
  for (const guildId of [HERE, THERE]) {
    await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', $2)`, [guildId, OWNER]);
    await query(
      `INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at)
       VALUES ($1, 'fresh', now(), now() + interval '1 hour')`,
      [guildId],
    );
    await query(
      `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions) VALUES
         ($1, $1, 'e', 0, 0), ($1, $2, 'r', 1, 0)`,
      [guildId, ROLE],
    );
    for (const userId of [OWNER, MOD, ADMIN]) {
      await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [guildId, userId]);
    }
    for (const userId of [MOD, ADMIN]) {
      await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, $3)', [
        guildId,
        userId,
        ROLE,
      ]);
    }
    await query(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
       SELECT $1, $2, capability, 'allow' FROM unnest($3::text[]) AS capability`,
      [guildId, ROLE, ['core.permissions.manage', 'core.members.block', 'core.setup', 'lab.manage', 'lab.view']],
    );
  }
  const pool = database.pool('empirebot_bot');
  authorizer = createAuthorizer({
    pool,
    manifests,
    requireTwoFactor: false,
    botUserId: () => undefined,
    logger: silentLogger(),
  });
  suspensions = createSuspensionService({ pool, authorizer });
});

afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

beforeEach(async () => {
  await query('DELETE FROM empirebot.staff_suspension');
  await query('DELETE FROM empirebot.audit_event');
});

describe('a suspended staff member', () => {
  it('is refused every sensitive capability, of the core and of a module, and keeps the rest', async () => {
    expect(await may(MOD, 'lab.manage')).toEqual({ allowed: true });

    await suspend(MOD);

    for (const capability of ['core.permissions.manage', 'core.members.block', 'lab.manage']) {
      expect({ capability, ...(await may(MOD, capability)) }).toEqual({ capability, ...refused });
    }
    for (const capability of ['core.setup', 'lab.view']) {
      expect(await may(MOD, capability)).toEqual({ allowed: true });
    }
  });

  it('is so in that server only, and nobody else is', async () => {
    await suspend(MOD);

    expect(await may(MOD, 'lab.manage', THERE)).toEqual({ allowed: true });
    expect(await may(ADMIN, 'lab.manage')).toEqual({ allowed: true });
  });

  it('cannot be so as the owner, whatever their row says', async () => {
    await suspend(OWNER);

    expect(await may(OWNER, 'lab.manage')).toEqual({ allowed: true });
    expect(await suspensions.lift({ guildId: HERE, userId: OWNER, staff: staff(OWNER) })).toEqual({
      ok: false,
      reasonKey: 'errors.not_suspended',
    });
  });
});

describe('a row that suspends nothing', () => {
  it('refuses its person nothing, also once they are not the owner, and is no suspension to lift', async () => {
    await suspend(MOD, HERE, false);

    expect(await may(MOD, 'lab.manage')).toEqual({ allowed: true });
    expect(await suspensions.lift({ guildId: HERE, userId: MOD, staff: staff(OWNER) })).toEqual({
      ok: false,
      reasonKey: 'errors.not_suspended',
    });
    expect(await rows()).toMatchObject([{ lifted: false }]);
  });
});

describe('lifting a suspension', () => {
  const lift = (by: string, userId = MOD) => suspensions.lift({ guildId: HERE, userId, staff: staff(by) });

  it('is for the owner alone, whoever else holds the capability', async () => {
    await suspend(MOD);

    expect(await lift(ADMIN)).toEqual({ ok: false, reasonKey: 'errors.owner_only' });
    expect(await lift(MOD)).toEqual({ ok: false, reasonKey: 'errors.actor_suspended' });
    expect(await rows()).toMatchObject([{ lifted: false }]);
  });

  it('gives back what was refused, with an audit row, and once only', async () => {
    await suspend(MOD);

    expect(await lift(OWNER)).toEqual({ ok: true });

    expect(await may(MOD, 'lab.manage')).toEqual({ allowed: true });
    expect(await rows()).toEqual([{ guild_id: HERE, user_id: MOD, lifted_by: OWNER, lifted: true }]);
    expect(await query(`SELECT actor_id, target_id, action, detail FROM empirebot.audit_event WHERE outcome = 'success'`)).toEqual([
      { actor_id: OWNER, target_id: MOD, action: 'core.permissions.manage', detail: { change: 'suspension_lifted' } },
    ]);
    expect(await lift(OWNER)).toEqual({ ok: false, reasonKey: 'errors.not_suspended' });
  });
});

describe('what is kept of a suspension', () => {
  const context = () => ({ db: database.pool('empirebot_bot'), pseudonymOf: () => `p:${'0'.repeat(64)}` });
  const person = (userId: string) => ({ guildId: HERE, userId });

  beforeEach(async () => {
    await suspend(MOD);
    await query(`UPDATE empirebot.staff_suspension SET lifted_at = now(), lifted_by = $1`, [ADMIN]);
  });

  it('is exported to its person with no id of who lifted it', async () => {
    // The core answers all of them at once.
    const sections = (await coreData.export(context(), person(MOD))) as readonly ExportSection[];

    const found = sections.find(({ name }) => name === 'suspension');
    expect(Object.keys(found?.records[0] ?? {}).sort()).toEqual(['liftedAt', 'suspendedAt', 'suspends']);
  });

  it('stays when its person erases, and forgets who lifted it when that one erases', async () => {
    for (const userId of [MOD, ADMIN]) {
      await transaction(database.pool('empirebot_bot'), (tx) =>
        coreData.erase(context(), person(userId), new Date(), tx),
      );
    }

    expect(await rows()).toEqual([{ guild_id: HERE, user_id: MOD, lifted_by: null, lifted: true }]);
  });

  const purge = (days: number) =>
    transaction(database.pool('empirebot_bot'), (tx) =>
      purgeByAge(tx, new Date(Date.now() + days * 86_400_000), 45),
    );

  it('goes a day after a lift', async () => {
    await purge(0.9);
    expect(await rows()).toHaveLength(1);

    await purge(1.1);
    expect(await rows()).toEqual([]);
  });

  it('that suspends nothing goes a day later once announced, and one that stands never does', async () => {
    await query('DELETE FROM empirebot.staff_suspension');
    // By the mark, not by who owns the server now: ADMIN was owner once, and OWNER was suspended before being it.
    await suspend(ADMIN, HERE, false);
    await suspend(OWNER);

    await purge(1.1);
    expect(await rows()).toHaveLength(2);
    await query('UPDATE empirebot.staff_suspension SET announced_at = now()');
    await purge(1.1);

    expect(await rows()).toMatchObject([{ user_id: OWNER }]);
  });
});
