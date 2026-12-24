// The end of temporary bans against a real PostgreSQL with the rights of bot, the real authorize, a fake Discord and a
// clock of the test: each row of "At the end of a ban" and "Races" (docs/contracts/moderation.md).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { CallResult, ModerationPort, StaffNotice } from '../../packages/contracts/src/index.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { createLogger } from '../../packages/core/src/logger.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createTestDatabase, runMigrate, type TestDatabase } from '../../packages/core/src/testkit/database.testkit.js';
import { eraseFromCases, purgeCases } from '../../packages/db/src/index.js';
import { createModerationService, type ModerationService, type Staff } from '../../packages/domain/src/index.js';
import { moderationManifest } from '../../packages/modules/src/moderation/index.js';

const A = '1';
const B = '2';
const C = '3';
const OWNER = '90';
const BOT = '91';
const MOD = '11';
const MEMBER = '40';
const PEER = '41';
const REASON = 'synthetic reason';
const MINUTE = 60_000;
const HOUR = 3_600_000;

const lines: string[] = [];
const logger = createLogger('test', 'info', { write: (line: string) => lines.push(line) });
let database: TestDatabase;
let authorizer: ReturnType<typeof createAuthorizer>;
let now: number;
let numbers = new Map<string, number>();

/** What staff were told, and whether the message arrives. */
let told: { guildId: string; notices: readonly StaffNotice[] }[];
let delivered: boolean;

// What Discord holds, and how it answers, by "server:user".
const bans = new Map<string, string>();
let requests: string[];
let say: {
  holds: (guildId: string) => boolean;
  read: (key: string) => unknown;
  remove: (key: string, signal: AbortSignal) => Promise<CallResult> | CallResult;
};

const at = ({ guildId, userId }: { guildId: string; userId: string }) => `${guildId}:${userId}`;
const port: ModerationPort = {
  member: async () => null,
  async ban(person) {
    requests.push(`read ${at(person)}`);
    await say.read(at(person));
    const reason = bans.get(at(person));
    return reason === undefined ? null : { reason };
  },
  mayAct: async () => true,
  mayUnban: async (guildId) => say.holds(guildId),
  bans: async () => [],
  async addBan(person, { reason }) {
    bans.set(at(person), reason);
    return 'done';
  },
  async removeBan(person, { reason, signal }) {
    requests.push(`remove ${at(person)} ${reason}`);
    const result = await say.remove(at(person), signal);
    if (result === 'done') bans.delete(at(person));
    return result;
  },
  kick: async () => 'done',
  setTimeout: async () => 'done',
  directMessage: async () => true,
};

const service = (options: Partial<Parameters<typeof createModerationService>[0]> = {}): ModerationService =>
  createModerationService({
    pool: database.pool('empirebot_bot'),
    authorizer,
    port,
    staff: {
      async tell(guildId, notices) {
        // The expiry passes its rows as they are: the server is beside them.
        told.push({ guildId, notices: notices.map((one) => ({ ...one, guildId: undefined })) });
        return delivered;
      },
    },
    limit: { punishments: 10, windowMinutes: 10 },
    logger,
    now: () => new Date(now),
    ...options,
  });

const run = async (on = service(), signal = new AbortController().signal) => {
  await (await on.expire(signal)).told;
};
const owner: Staff = { guildId: A, channelId: null, actor: { kind: 'member', userId: OWNER }, interaction: { actorRoleIds: [] } };

const query = async (sql: string, values: unknown[] = []) =>
  (await database.pool('postgres').query(sql, values)).rows as Record<string, unknown>[];
const closings = (guildId = A) =>
  query('SELECT number, closed_as FROM empirebot.moderation_case WHERE guild_id = $1 ORDER BY number', [guildId]);
const audit = () =>
  query(
    `SELECT actor_id, target_id, reason, outcome FROM empirebot.audit_event WHERE outcome <> 'denied' ORDER BY id`,
  );
const expired = { actor_id: 'moderation.expiry', target_id: MEMBER, reason: REASON, outcome: 'success' };
const removals = () => requests.filter((request) => request.startsWith('remove'));

interface Seed {
  readonly guildId?: string;
  readonly userId?: string;
  /** From now; null for a permanent ban. */
  readonly endsIn?: number | null;
  readonly state?: string;
  readonly closedAs?: string;
  readonly authorId?: string | null;
  /** What Discord shows; the case's reason when absent, no ban when null. */
  readonly banned?: string | null;
}

/** A case of a ban and the ban in Discord. */
async function seed({ guildId = A, userId = MEMBER, endsIn = -HOUR / 4, ...more }: Seed = {}): Promise<number> {
  const { state = 'applied', closedAs = null, authorId = MOD, banned } = more;
  const number = (numbers.get(guildId) ?? 0) + 1;
  numbers.set(guildId, number);
  await query(
    `INSERT INTO empirebot.moderation_counter (guild_id, last_number) VALUES ($1, $2)
     ON CONFLICT (guild_id) DO UPDATE SET last_number = excluded.last_number`,
    [guildId, number],
  );
  await query(
    `INSERT INTO empirebot.moderation_case
       (guild_id, number, kind, target_id, author_id, author_erased, reason, request_id, state, created_at, ends_at,
        closed_at, closed_as)
     VALUES ($1, $2, 'ban', $3, $4, $4::bigint IS NULL, $5, $6, $7, $8, $9, $10, $11)`,
    [
      guildId,
      number,
      userId,
      authorId,
      REASON,
      `seed-${guildId}-${number}`,
      state,
      new Date(now - 24 * HOUR),
      endsIn === null ? null : new Date(now + endsIn),
      closedAs === null ? null : new Date(now),
      closedAs,
    ],
  );
  if (banned !== null) bans.set(`${guildId}:${userId}`, banned ?? `#${number} ${authorId} ${REASON}`);
  return number;
}

const seedMany = async (count: number, guildId = A) => {
  for (let one = 0; one < count; one += 1) await seed({ guildId, userId: String(1000 + one) });
};

beforeAll(async () => {
  database = await createTestDatabase();
  const manifests = [coreManifest, moderationManifest];
  await runMigrate(database, { manifests });
  for (const guildId of [A, B, C]) {
    await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', $2)`, [guildId, OWNER]);
    await query(
      `INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at)
       VALUES ($1, 'fresh', now(), now() + interval '1 hour')`,
      [guildId],
    );
  }
  await query(
    `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions) VALUES
       (1, 1, 'e', 0, 0), (1, 103, 'bot', 5, 0), (1, 104, 'top', 9, 0)`,
  );
  for (const userId of [OWNER, BOT]) {
    await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [A, userId]);
  }
  await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, 103)', [A, BOT]);
  await query('INSERT INTO empirebot.staff_verification (user_id) VALUES ($1)', [OWNER]);
  authorizer = createAuthorizer({
    pool: database.pool('empirebot_bot'),
    manifests,
    requireTwoFactor: true,
    botUserId: () => BOT,
    logger,
  });
});
afterAll(async () => {
  await authorizer.close();
  await database.drop();
});

beforeEach(async () => {
  for (const table of ['moderation_case', 'moderation_counter', 'staff_suspension', 'audit_event']) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  now = Date.now();
  numbers = new Map();
  requests = [];
  told = [];
  delivered = true;
  lines.length = 0;
  bans.clear();
  say = { holds: () => true, read: () => undefined, remove: () => 'done' };
});

describe('at the end of a ban', () => {
  it('lifts it with the module off, and writes who did it', async () => {
    await seed();

    await run();

    expect(removals()).toEqual([`remove 1:${MEMBER} #1 expired`]);
    expect(await closings()).toEqual([{ number: 1, closed_as: 'expired' }]);
    expect(await audit()).toEqual([expired]);
  });

  it.each<[string, Seed]>([
    ['whose end is 1 ms ahead', { endsIn: 1 }],
    ['that is permanent', { endsIn: null }],
    ['that is pending', { state: 'pending' }],
    ['that failed', { state: 'failed' }],
    ['that is closed', { closedAs: 'lifted' }],
  ])('leaves a case %s', async (_, one) => {
    await seed(one);

    await run();

    expect([requests, bans.size, await audit()]).toEqual([[], 1, []]);
  });

  it.each<[string, Seed]>([
    ['long after the end, as after a stop of the process', { endsIn: -900 * 24 * HOUR }],
    ['whose result was never confirmed', { state: 'unknown' }],
    ['whose author erased their data', { authorId: null, banned: `#1 100000000000000001 ${REASON}` }],
  ])('lifts a ban %s', async (_, one) => {
    await seed(one);

    await run();

    expect(await closings()).toEqual([{ number: 1, closed_as: 'expired' }]);
  });

  it('lifts it whoever made it, also suspended and gone by then', async () => {
    await seed();
    await query('INSERT INTO empirebot.staff_suspension (guild_id, user_id) VALUES ($1, $2)', [A, MOD]);

    await run();

    expect(await closings()).toEqual([{ number: 1, closed_as: 'expired' }]);
  });

  it('closes a ban already gone as expired, without a removal', async () => {
    await seed({ banned: null });

    await run();

    expect(removals()).toEqual([]);
    expect(await audit()).toEqual([expired]);
  });

  it('closes it as lifted, naming who asked, when an unban was never confirmed', async () => {
    await seed({ banned: null });
    await query(`UPDATE empirebot.moderation_case SET undo_by = $1, undo_reason = 'why'`, [OWNER]);

    await run();

    expect(await closings()).toEqual([{ number: 1, closed_as: 'lifted' }]);
    expect(await audit()).toMatchObject([{ actor_id: OWNER, reason: 'why' }]);
  });

  it.each([`#1 ${MOD} another reason`, ''])('leaves a ban that is not the case’s: %j', async (banned) => {
    await seed({ banned });

    await run();

    expect([removals(), bans.size]).toEqual([[], 1]);
    expect(await closings()).toEqual([{ number: 1, closed_as: 'replaced' }]);
    expect(await audit()).toEqual([{ ...expired, outcome: 'failure' }]);
  });

  it.each<[string, () => unknown]>([
    ['the bot has no BanMembers', () => void (say.holds = () => false)],
    ['the mirror is stale', () => query(`UPDATE empirebot.guild_sync SET heartbeat_at = now() - interval '1 hour'`)],
    ['the server is not connected', () => void (say.holds = () => { throw new Error('not connected'); })],
  ])('asks Discord nothing while %s, and lifts it at a later run', async (_, break_) => {
    await seed();
    const one = service();
    await break_();
    try {
      await run(one);

      expect([requests, await closings()]).toEqual([[], [{ number: 1, closed_as: null }]]);
    } finally {
      await query(`UPDATE empirebot.guild_sync SET heartbeat_at = now() + interval '1 hour'`);
    }
    say.holds = () => true;
    await run(one);
    expect(await closings()).toEqual([{ number: 1, closed_as: 'expired' }]);
  });

  it.each<[string, () => void]>([
    ['the read fails', () => void (say.read = () => Promise.reject(new Error('unreadable')))],
    ['the removal is refused', () => void (say.remove = () => 'refused')],
    ['the result is unknown', () => void (say.remove = () => 'unknown')],
    ['the removal throws', () => void (say.remove = () => Promise.reject(new Error('lost')))],
  ])('keeps it open when %s, and tries again', async (_, break_) => {
    await seed();
    const one = service();
    break_();

    await run(one);

    expect([await closings(), await audit()]).toEqual([[{ number: 1, closed_as: null }], []]);
    say = { holds: () => true, read: () => undefined, remove: () => 'done' };
    await run(one);
    expect(await audit()).toEqual([expired]);
  });

  it('closes as expired when the removal answers that there is no ban', async () => {
    await seed();
    say.remove = () => 'not_found';

    await run();

    expect(await closings()).toEqual([{ number: 1, closed_as: 'expired' }]);
  });

  it('keeps open a temporary ban that Discord does not show yet, until a later read', async () => {
    await seed({ state: 'pending', banned: null, endsIn: HOUR });

    await service().recover(0);
    expect(await closings()).toEqual([{ number: 1, closed_as: null }]);
    await service().reconcile();

    expect(await closings()).toEqual([{ number: 1, closed_as: 'not_found' }]);
  });

  it('leaves to the expiry a pending ban that recovery finds gone after its end', async () => {
    await seed({ state: 'pending', banned: null });

    await service().recover(0);
    expect(await closings()).toEqual([{ number: 1, closed_as: null }]);
    await run();

    expect(await closings()).toEqual([{ number: 1, closed_as: 'expired' }]);
  });
});

describe('the system actor of the expiry', () => {
  it.each<[string, string, boolean]>([
    ['moderation.expiry', 'moderation.ban', true],
    ['moderation.expiry', 'moderation.kick', false],
    ['moderation.expiry', 'core.permissions.manage', false],
    ['moderation.other', 'moderation.ban', false],
  ])('as %s may use %s: %s', async (origin, capability, allowed) => {
    const answer = await authorizer.authorize({ actor: { kind: 'system', origin }, guildId: A, capability });

    expect(answer.allowed).toBe(allowed);
  });
});

describe('a server that fails', () => {
  it('holds up no other with a read that never answers', async () => {
    await seed({ guildId: A });
    await seed({ guildId: B });
    await seed({ guildId: C });
    say.read = (key) => (key.startsWith('1:') ? new Promise(() => undefined) : undefined);
    const one = service({ expiryLimitMs: 50 });

    await run(one);

    expect([await closings(B), await closings(C)]).toEqual([
      [{ number: 1, closed_as: 'expired' }],
      [{ number: 1, closed_as: 'expired' }],
    ]);
    say.read = () => undefined;
    await run(one);
    expect(await closings(A)).toEqual([{ number: 1, closed_as: 'expired' }]);
  });

  it('is asked once a run when it refuses a removal', async () => {
    await seedMany(3);
    say.remove = () => 'refused';

    await run();

    expect(removals()).toHaveLength(1);
  });

  it('does not hold its other cases behind one that always fails', async () => {
    await seed({ userId: '41', endsIn: -HOUR });
    await seed({ userId: '42' });
    say.remove = (key) => (key === '1:41' ? 'refused' : 'done');
    const one = service();

    await run(one);
    await run(one);

    expect(await closings()).toEqual([
      { number: 1, closed_as: null },
      { number: 2, closed_as: 'expired' },
    ]);
  });
});

describe('a run', () => {
  it('takes 20 cases of a server, serves the others, then goes on', async () => {
    await seedMany(200);
    await seed({ guildId: B });

    await run();

    const served = removals().map((request) => request.split(' ')[1]?.split(':')[0]);
    expect(served.indexOf(B)).toBe(20);
    expect(served).toHaveLength(201);
  });

  it('out of time stops taking cases, and the next one starts after the last server served', async () => {
    await seed({ guildId: A });
    await seed({ guildId: B });
    const one = service();
    const stop = new AbortController();
    say.remove = () => {
      stop.abort();
      return 'done';
    };

    await run(one, stop.signal);
    say.remove = () => 'done';
    await seed({ guildId: A, userId: '41' });
    requests = [];
    await run(one);

    expect(removals().map((request) => request.split(' ')[1])).toEqual([`2:${MEMBER}`, '1:41']);
  });

  it('sends no removal once its signal aborted during the read', async () => {
    await seed();
    const stop = new AbortController();
    say.read = () => stop.abort();

    await run(service(), stop.signal);

    expect([removals(), await closings()]).toEqual([[], [{ number: 1, closed_as: null }]]);
  });

  it('aborts a removal held past the limit, and keeps the case', async () => {
    await seed();
    let aborted = false;
    say.remove = (_, signal) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve(((aborted = true), 'unknown'))));

    await run(service({ expiryLimitMs: 50 }));

    expect([aborted, await closings()]).toEqual([true, [{ number: 1, closed_as: null }]]);
  });
});

describe('what meets the expiry', () => {
  let release: () => void;
  const ban = (one: ModerationService) =>
    one.punish({
      staff: owner,
      requestId: `again-${now}`,
      kind: 'ban',
      targetId: MEMBER,
      reason: 'again',
      notice: () => ({ key: 'told' }),
    });
  const unban = (one: ModerationService) => one.undo({ staff: owner, kind: 'ban', targetId: MEMBER, reason: 'why' });

  it('waits its turn: unban and ban answer "in progress", and the new ban stands', async () => {
    await seed();
    const one = service();
    say.read = () => new Promise<void>((resolve) => (release = resolve));
    const running = run(one);
    await expect.poll(() => requests).toHaveLength(1);
    say.read = () => undefined;

    for (const command of [unban(one), ban(one)]) {
      expect(await command).toEqual({ ok: false, error: 'in_progress', caseNumber: 1 });
    }
    release();
    await running;

    expect(await unban(one)).toEqual({ ok: false, error: 'no_open_case' });
    expect(await ban(one)).toMatchObject({ ok: true, number: 2 });
    await run(one);
    expect(bans.get(`1:${MEMBER}`)).toBe(`#2 ${OWNER} again`);
  });

  it('leaves a case alone while an unban holds the member, past its end too', async () => {
    await seed();
    const one = service();
    say.remove = () => new Promise<CallResult>((resolve) => (release = () => resolve('done')));
    const unbanning = unban(one);
    await expect.poll(removals).toHaveLength(1);
    requests = [];

    await run(one);

    expect(requests).toEqual([]);
    expect(await ban(one)).toEqual({ ok: false, error: 'in_progress', caseNumber: 1 });
    release();
    expect(await unbanning).toMatchObject({ ok: true });
    expect(await closings()).toEqual([{ number: 1, closed_as: 'lifted' }]);
  });

  it('keeps a case that failed going last, also after a run skipped it', async () => {
    await seed();
    const one = service();
    say.remove = () => 'refused';
    await run(one);
    say.remove = () => new Promise<CallResult>((resolve) => (release = () => resolve('refused')));
    const unbanning = unban(one);
    await expect.poll(removals).toHaveLength(2);
    await run(one);
    release();
    await unbanning;
    await seed({ userId: PEER, endsIn: -MINUTE });
    say.remove = () => 'done';
    requests = [];

    await run(one);

    expect(removals().map((request) => request.split(' ')[1])).toEqual([`${A}:${PEER}`, `${A}:${MEMBER}`]);
  });

  it('names who asked for an unban that landed while Discord was read', async () => {
    await seed({ banned: null, endsIn: HOUR });
    say.read = () => query(`UPDATE empirebot.moderation_case SET undo_by = $1, undo_reason = 'why'`, [MOD]);

    await service().reconcile();

    expect(await closings()).toEqual([{ number: 1, closed_as: 'lifted' }]);
    expect(await audit()).toEqual([{ actor_id: MOD, target_id: MEMBER, reason: 'why', outcome: 'success' }]);
  });

  it('lifts on while telling staff hangs', async () => {
    await seed({ banned: 'by hand' });
    let calls = 0;
    const one = service({
      staff: {
        tell: () => {
          calls += 1;
          return new Promise<boolean>((resolve) => (release = () => resolve(true)));
        },
      },
    });
    const first = await one.expire(new AbortController().signal);
    await expect.poll(() => calls).toBe(1);
    await seed({ userId: PEER });

    await one.expire(new AbortController().signal);

    expect(removals().map((request) => request.split(' ')[1])).toEqual([`${A}:${PEER}`]);
    expect(calls).toBe(1);
    release();
    await first.told;
  });

  it('closes once, with one audit row, however many runs', async () => {
    await seed();
    const one = service();

    await Promise.all([run(one), run(one), run()]);

    expect(await audit()).toEqual([expired]);
  });

  it('finds closed what was unbanned before it', async () => {
    await seed();
    const one = service();

    await unban(one);
    requests = [];
    await run(one);

    expect([requests, await closings()]).toEqual([[], [{ number: 1, closed_as: 'lifted' }]]);
  });

  it('closes as expired whoever was unbanned by hand and is back above the bot', async () => {
    await seed({ banned: null });
    await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [A, MEMBER]);
    await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, 104)', [A, MEMBER]);
    try {
      await run();

      expect([await closings(), told]).toEqual([[{ number: 1, closed_as: 'expired' }], []]);
    } finally {
      await query('DELETE FROM empirebot.member_role WHERE user_id = $1', [MEMBER]);
      await query('DELETE FROM empirebot.member WHERE user_id = $1', [MEMBER]);
    }
  });
});

describe('telling staff', () => {
  const notLifted = { problem: 'not_lifted', number: 1, memberId: MEMBER };
  const replaced = { problem: 'replaced', number: 1, memberId: MEMBER };
  const failureRow = { ...expired, outcome: 'failure' };

  it('tells once of a ban still open an hour after its end, with one failure row', async () => {
    await seed({ endsIn: -HOUR + 1000 });
    say.holds = () => false;
    const one = service();

    await run(one);
    expect(told).toEqual([]);
    now += 1000;
    await run(one);
    await run(one);

    expect(told).toEqual([{ guildId: A, notices: [notLifted] }]);
    expect(await audit()).toEqual([failureRow]);
  });

  it('tries an undelivered one again, and writes the row only once it is told', async () => {
    await seed({ endsIn: -2 * HOUR });
    say.holds = () => false;
    delivered = false;
    const one = service();

    await run(one);
    expect(await audit()).toEqual([]);
    delivered = true;
    await run(one);
    await run(one);

    expect(told).toHaveLength(2);
    expect(await audit()).toEqual([failureRow]);
  });

  it('tells of a replaced ban, also one already told as not lifted', async () => {
    await seed({ endsIn: -2 * HOUR, banned: 'by hand' });
    say.holds = () => false;
    const one = service();
    await run(one);
    say.holds = () => true;

    await run(one);
    await run(one);

    expect(told.map(({ notices }) => notices)).toEqual([[notLifted], [replaced]]);
  });

  it('gives a line per case in one call for a server, with no id of a member who erased their data', async () => {
    await seed({ banned: 'by hand' });
    await seed({ userId: '41', banned: 'by hand' });
    await query(`UPDATE empirebot.moderation_case SET link_ends_at = now() + interval '1 day', link_origin = 'erase'
                  WHERE number = 1`);

    await run();

    expect(told).toEqual([
      { guildId: A, notices: [{ ...replaced, memberId: null }, { problem: 'replaced', number: 2, memberId: '41' }] },
    ]);
  });
});

describe('a member who erased their data', () => {
  const erase = async () => {
    const client = await database.pool('empirebot_bot').connect();
    try {
      await eraseFromCases(client, { guildId: A, userId: MEMBER }, new Date(now));
    } finally {
      client.release();
    }
  };
  const nobody = { target_id: null, reason: null };

  it('is unbanned all the same, and named nowhere', async () => {
    await seed();
    await erase();
    // A case is not deleted while its ban stands, also past the end of its link.
    await query(`UPDATE empirebot.moderation_case SET link_ends_at = now() - interval '1 day'`);
    const client = await database.pool('empirebot_bot').connect();
    try {
      await purgeCases(client, new Date(now));
    } finally {
      client.release();
    }
    await query(`UPDATE empirebot.guild_sync SET heartbeat_at = now() - interval '1 hour'`);
    try {
      await run();
    } finally {
      await query(`UPDATE empirebot.guild_sync SET heartbeat_at = now() + interval '1 hour'`);
    }

    await run();

    expect(await closings()).toEqual([{ number: 1, closed_as: 'expired' }]);
    expect(await query('SELECT DISTINCT target_id FROM empirebot.audit_event')).toEqual([{ target_id: null }]);
    expect(await audit()).toMatchObject([nobody]);
    expect(lines.join('')).not.toContain(`"${MEMBER}"`);
  });

  it.each<[string, CallResult]>([
    ['an undo', 'done'],
    ['a failed undo', 'refused'],
  ])('is not named by %s that ends after the erase', async (_, result) => {
    await seed({ endsIn: HOUR });
    say.remove = async () => {
      await erase();
      return result;
    };

    await service().undo({ staff: owner, kind: 'ban', targetId: MEMBER, reason: 'why' });

    expect(await audit()).toMatchObject([nobody]);
  });
});
