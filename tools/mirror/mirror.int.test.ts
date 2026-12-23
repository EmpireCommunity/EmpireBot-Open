// The mirror from gateway dispatches to rows, with the rights of bot. It lives here because it joins two packages and
// the database testkit of a third.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestDatabase, runMigrate, silentLogger, type TestDatabase } from '../../packages/core/src/testkit/database.testkit.js';
import { createMirrorStore } from '../../packages/db/src/mirror.js';
import { createMirror, type Mirror, type MirrorDependencies } from '../../packages/gateway/src/mirror.js';

const CHANNEL_OBFUSCATED = 1 << 17;

let database: TestDatabase;
const open: Mirror[] = [];
beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database);
});
afterAll(async () => {
  await Promise.all(open.map((mirror) => mirror.stop()));
  await database.drop();
});

let next = 1000;
const newId = () => String((next += 1));

function start(overrides: Partial<MirrorDependencies> = {}) {
  const requests: { guildId: string; nonce: string }[] = [];
  const store = createMirrorStore(database.pool('empirebot_bot'));
  const mirror = createMirror({
    store,
    logger: silentLogger(),
    signal: new AbortController().signal,
    isAllowedGuild: () => true,
    requestMembers: (_, guildId, nonce) => void requests.push({ guildId, nonce }),
    lost: () => undefined,
    ...overrides,
  });
  open.push(mirror);
  const send = async (type: string, data: unknown) => {
    mirror.dispatch(type, data, 0);
    await mirror.idle();
  };
  const chunk = (guildId: string, members: unknown[], index = 0, count = 1) => {
    const nonce = requests.findLast((request) => request.guildId === guildId)?.nonce;
    return send('GUILD_MEMBERS_CHUNK', { guild_id: guildId, members, chunk_index: index, chunk_count: count, nonce });
  };
  return { mirror, store, send, chunk, requests };
}

const role = (id: string, name = 'r') => ({ id, name, position: 1, permissions: '8', managed: false });
const member = (userId: string, roles: string[] = []) => ({
  user: { id: userId },
  roles,
  joined_at: '2026-01-02T03:04:05.000Z',
});
const guild = (id: string, extra: { roles?: unknown[]; channels?: unknown[] } = {}) => ({
  id,
  name: 'server',
  owner_id: '7',
  joined_at: '2026-01-01T00:00:00.000Z',
  roles: [role(id, '@everyone'), ...(extra.roles ?? [])],
  channels: extra.channels ?? [],
});

async function select(sql: string, ...values: unknown[]) {
  const result = await database.pool('postgres').query(sql, values);
  return result.rows as Record<string, unknown>[];
}

const server = async (id: string) =>
  (
    await select(
      `SELECT g.left_at IS NOT NULL AS left, g.purge_after IS NOT NULL AS purging, s.state, s.synced_at, s.heartbeat_at
         FROM empirebot.guild g JOIN empirebot.guild_sync s ON s.guild_id = g.id WHERE g.id = $1`,
      id,
    )
  )[0];

const members = (guildId: string) =>
  select(
    `SELECT m.user_id::text AS user, m.left_at IS NOT NULL AS left,
            coalesce(array_agg(r.role_id::text ORDER BY r.role_id) FILTER (WHERE r.role_id IS NOT NULL), '{}') AS roles
       FROM empirebot.member m LEFT JOIN empirebot.member_role r USING (guild_id, user_id)
      WHERE m.guild_id = $1 GROUP BY m.user_id, m.left_at ORDER BY m.user_id`,
    guildId,
  );

describe('full synchronization', () => {
  it('is fresh only after every chunk, and a partial list changes no membership', async () => {
    const test = start();
    const id = newId();
    await test.send('GUILD_CREATE', guild(id, { roles: [role('51')] }));
    await test.chunk(id, [member('1', ['51']), member('2')]);
    expect(await server(id)).toMatchObject({ state: 'fresh', left: false });
    const before = await members(id);

    // A new session of the same server: the rows are stale again, and only half of the new list arrives.
    await test.send('READY', { guilds: [{ id }] });
    expect(await server(id)).toMatchObject({ state: 'stale' });
    const again = start();
    await again.send('GUILD_CREATE', guild(id, { roles: [role('51')] }));
    await again.chunk(id, [member('3')], 0, 2);

    expect(await server(id)).toMatchObject({ state: 'syncing' });
    expect(await members(id)).toEqual(before);

    await again.chunk(id, [member('1')], 1, 2);
    expect(await server(id)).toMatchObject({ state: 'fresh' });
    expect(await members(id)).toEqual([
      { user: '1', left: false, roles: [] },
      { user: '2', left: true, roles: [] },
      { user: '3', left: false, roles: [] },
    ]);
  });

  it('never overwrites a later event with an older list, nor a language or gender', async () => {
    const test = start();
    const id = newId();
    await test.send('GUILD_CREATE', guild(id, { roles: [role('51'), role('52')] }));
    await test.chunk(id, [member('1'), member('2')]);
    await select("UPDATE empirebot.member SET locale = 'pt-BR', gender = 'neutral' WHERE guild_id = $1", id);
    const again = start();
    await again.send('GUILD_CREATE', guild(id, { roles: [role('51'), role('52')] }));

    // Between the request and its answer: 1 gains a role, 2 leaves, 3 arrives. Discord still answers with the old list.
    await again.send('GUILD_MEMBER_UPDATE', { guild_id: id, ...member('1', ['52']) });
    await again.send('GUILD_MEMBER_REMOVE', { guild_id: id, user: { id: '2' } });
    await again.send('GUILD_MEMBER_ADD', { guild_id: id, ...member('3', ['51']) });
    await again.chunk(id, [member('1', ['51']), member('2', ['51'])]);

    expect(await members(id)).toEqual([
      { user: '1', left: false, roles: ['52'] },
      { user: '2', left: true, roles: [] },
      { user: '3', left: false, roles: ['51'] },
    ]);
    expect(
      await select("SELECT locale, gender FROM empirebot.member WHERE guild_id = $1 AND user_id = '1'", id),
    ).toEqual([{ locale: 'pt-BR', gender: 'neutral' }]);
  });

  it('writes one server in the order of its events', async () => {
    const test = start();
    const id = newId();

    // Without waiting between them: the first write is slower than the ones that follow.
    test.mirror.dispatch('GUILD_CREATE', guild(id, { roles: [role('51', 'first')] }), 0);
    test.mirror.dispatch('GUILD_ROLE_UPDATE', { guild_id: id, role: role('51', 'second') }, 0);
    test.mirror.dispatch('GUILD_ROLE_UPDATE', { guild_id: id, role: role('51', 'third') }, 0);
    await test.mirror.idle();

    expect(await select("SELECT name FROM empirebot.guild_role WHERE guild_id = $1 AND role_id = '51'", id)).toEqual([
      { name: 'third' },
    ]);
  });

  it('keeps a hidden channel without name or overwrites, and only role overwrites of the others', async () => {
    const test = start();
    const id = newId();
    const overwrites = [
      { id: '51', type: 0, allow: '1024', deny: '0' },
      { id: '1', type: 1, allow: '1024', deny: '0' },
    ];
    const channel = { id: '61', type: 0, position: 2, name: 'general', permission_overwrites: overwrites };
    await test.send('GUILD_CREATE', guild(id, { channels: [channel] }));
    await test.send('CHANNEL_CREATE', {
      ...channel,
      id: '62',
      guild_id: id,
      name: '___hidden___',
      flags: CHANNEL_OBFUSCATED,
    });

    expect(
      await select('SELECT name, hidden, overwrites FROM empirebot.guild_channel WHERE guild_id = $1 ORDER BY channel_id', id),
    ).toEqual([
      { name: 'general', hidden: false, overwrites: [{ roleId: '51', allow: '1024', deny: '0' }] },
      { name: null, hidden: true, overwrites: [] },
    ]);

    await test.send('CHANNEL_DELETE', { ...channel, guild_id: id });
    expect(await select('SELECT channel_id::text AS id FROM empirebot.guild_channel WHERE guild_id = $1', id)).toEqual([
      { id: '62' },
    ]);
  });
});

describe('a deleted role', () => {
  const configure = async (guildId: string, roleId: string) => {
    await select(
      `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
       VALUES ($1, $2, 'core.setup', 'allow'), ($1, $2, 'core.audit.read', 'deny')`,
      guildId,
      roleId,
    );
    await select(
      `INSERT INTO empirebot.command_rule (guild_id, command_key, subject_type, subject_id, effect)
       VALUES ($1, 'sample.allowed', 'role', $2, 'allow'), ($1, 'sample.denied', 'role', $2, 'deny')`,
      guildId,
      roleId,
    );
  };
  const left = async (guildId: string) =>
    (
      await select(
        `SELECT role_id::text || ' grant ' || effect AS row FROM empirebot.permission_grant WHERE guild_id = $1
         UNION ALL SELECT subject_id::text || ' rule ' || effect FROM empirebot.command_rule WHERE guild_id = $1
         ORDER BY 1`,
        guildId,
      )
    ).map(({ row }) => row);

  it.each(['by its event', 'found by a synchronization'])(
    'takes its grants and deny rules with it and keeps its allow rules, %s',
    async (how) => {
      const test = start();
      const id = newId();
      await test.send('GUILD_CREATE', guild(id, { roles: [role('51'), role('52')] }));
      await configure(id, '51');
      await configure(id, '52');
      await test.chunk(id, [member('1', ['51', '52'])]);

      if (how === 'by its event') await test.send('GUILD_ROLE_DELETE', { guild_id: id, role_id: '51' });
      else await start().send('GUILD_CREATE', guild(id, { roles: [role('52')] }));

      expect(await left(id)).toEqual([
        '51 rule allow',
        '52 grant allow',
        '52 grant deny',
        '52 rule allow',
        '52 rule deny',
      ]);
      expect(await members(id)).toEqual([{ user: '1', left: false, roles: ['52'] }]);
    },
  );
});

describe('servers the bot is in', () => {
  it('does not treat an unavailable server as a departure, and gives it no heartbeat', async () => {
    const test = start();
    const id = newId();
    await test.send('GUILD_CREATE', guild(id));
    await test.chunk(id, [member('1')]);
    const before = await server(id);

    await test.send('GUILD_DELETE', { id, unavailable: true });
    await test.send('GUILD_CREATE', { id, unavailable: true });
    await test.mirror.heartbeat();

    expect(await server(id)).toEqual(before);
    expect(await members(id)).toEqual([{ user: '1', left: false, roles: [] }]);
  });

  it('writes a heartbeat for a server in step', async () => {
    const test = start();
    const id = newId();
    await test.send('GUILD_CREATE', guild(id));
    await select("UPDATE empirebot.guild_sync SET heartbeat_at = now() - interval '1 hour' WHERE guild_id = $1", id);

    await test.mirror.heartbeat();

    expect(
      await select("SELECT heartbeat_at > now() - interval '1 minute' AS recent FROM empirebot.guild_sync WHERE guild_id = $1", id),
    ).toEqual([{ recent: true }]);
  });

  it('marks a removal and clears both dates when the bot comes back', async () => {
    const test = start();
    const id = newId();
    await test.send('GUILD_CREATE', guild(id));

    await test.send('GUILD_DELETE', { id });
    expect(await server(id)).toMatchObject({ left: true, purging: true, state: 'stale' });

    await test.send('GUILD_CREATE', guild(id));
    expect(await server(id)).toMatchObject({ left: false, purging: false, state: 'syncing' });
  });

  it('marks, after a new session, the servers of its shard that Discord no longer lists', async () => {
    const test = start();
    // The shard of a server is (id >> 22) % shards.
    const [kept, gone, elsewhere] = [2n, 4n, 5n].map((n) => String(n << 22n)) as [string, string, string];
    for (const id of [kept, gone, elsewhere]) await test.send('GUILD_CREATE', guild(id));

    await start().send('READY', { guilds: [{ id: kept, unavailable: true }], shard: [0, 2] });

    expect(await server(kept)).toMatchObject({ left: false });
    expect(await server(gone)).toMatchObject({ left: true, purging: true });
    expect(await server(elsewhere)).toMatchObject({ left: false });
  });

  it('writes nothing of a server outside the allow list', async () => {
    const test = start({ isAllowedGuild: () => false });
    const id = newId();

    await test.send('GUILD_CREATE', guild(id));
    await test.send('GUILD_DELETE', { id });

    expect(await select('SELECT 1 AS found FROM empirebot.guild WHERE id = $1', id)).toEqual([]);
  });
});

describe('when something fails', () => {
  it('leaves the server stale after a failed write, and synchronizes it again', async () => {
    const real = createMirrorStore(database.pool('empirebot_bot'));
    let failing = false;
    const test = start({
      store: {
        ...real,
        saveRole: async (guildId, saved) => {
          if (failing) throw Object.assign(new Error(), { code: '57P01' });
          await real.saveRole(guildId, saved);
        },
      },
    });
    const id = newId();
    await test.send('GUILD_CREATE', guild(id));
    await test.chunk(id, [member('1')]);

    failing = true;
    await test.send('GUILD_ROLE_CREATE', { guild_id: id, role: role('51') });
    expect(await server(id)).toMatchObject({ state: 'stale' });
    await test.mirror.heartbeat();
    await test.mirror.idle();

    expect(await server(id)).toMatchObject({ state: 'syncing' });
    expect(await select('SELECT count(*)::int AS roles FROM empirebot.guild_role WHERE guild_id = $1', id)).toEqual([
      { roles: 2 },
    ]);
  });

  it('leaves the server stale after a payload it cannot read', async () => {
    const test = start();
    const id = newId();
    await test.send('GUILD_CREATE', guild(id));
    await test.chunk(id, [member('1')]);

    await test.send('GUILD_ROLE_UPDATE', { guild_id: id, role: { id: '51' } });

    expect(await server(id)).toMatchObject({ state: 'stale' });
  });
});
