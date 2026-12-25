// The moderation service against a real PostgreSQL with the rights of bot, the real authorize and a fake Discord: the
// order of the steps, the limits, pending and repeated requests, undo, recovery and reconciliation.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CallResult,
  DataClient,
  ExportSection,
  MessageSpec,
  ModerationPort,
  ModuleManifest,
  PunishmentKind,
  StaffNotice,
} from '../../packages/contracts/src/index.js';
import { NO_MEMBER_DATA } from '../../packages/contracts/src/index.js';
import { createAuthorizer } from '../../packages/core/src/authorization/authorizer.js';
import { createLogger } from '../../packages/core/src/logger.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createTestDatabase, runMigrate, type TestDatabase } from '../../packages/core/src/testkit/database.testkit.js';
import {
  createModerationService,
  type ModerationService,
  type PunishRequest,
  type RulePunishment,
  type Staff,
  STOPPED_BAN_MUTE_SECONDS,
} from '../../packages/domain/src/index.js';
import { eraseFromCases, purgeCases } from '../../packages/db/src/index.js';
import { moderationData } from '../../packages/modules/src/moderation/data.js';

const HERE = '1';
const OWNER = '90';
const BOT = '91';
const MOD = '11';
const PEER = '12';
const SENIOR = '13';
const PLAIN = '14';
const TOP = '15';
const UNVERIFIED = '16';
const MEMBER = '40';
const ABSENT = '41';
const ROLES: Record<string, string> = {
  [MOD]: '101',
  [PEER]: '101',
  [UNVERIFIED]: '101',
  [SENIOR]: '102',
  [BOT]: '103',
  [TOP]: '104',
};
const MANY = Array.from({ length: 40 }, (_, at) => String(1000 + at));
const REASON = 'synthetic reason';

const manifest: ModuleManifest = {
  id: 'moderation',
  data: moderationData,
  capabilities: ['ban', 'kick', 'mute', 'warn', 'history'].map((name) => ({
    key: `moderation.${name}`,
    sensitive: name !== 'history',
  })),
  systemOrigins: { 'moderation.expiry': ['moderation.ban'] },
};

// A module with rules, as automod will be.
const rulesManifest: ModuleManifest = {
  id: 'lab',
  data: NO_MEMBER_DATA,
  systemOrigins: { 'lab.flood': ['moderation.mute'], 'lab.bait': ['moderation.ban', 'moderation.mute'] },
};

const lines: string[] = [];
const logger = createLogger('test', 'info', { write: (line: string) => lines.push(line) });
let database: TestDatabase;
let authorizer: ReturnType<typeof createAuthorizer>;
let now: number;

// What Discord holds, and how it answers.
const members = new Map<string, Date | null>();
const bans = new Map<string, string>();
let calls: string[];
let notices: { userId: string; message: MessageSpec }[];
let say: {
  result: CallResult;
  /** Whether the call takes effect; by default only when it answers "done". */
  happens?: boolean;
  readable: boolean;
  may: boolean;
  message: () => Promise<boolean>;
  beforeAnswer?: (signal: AbortSignal) => Promise<unknown>;
};

async function act(name: string, signal: AbortSignal, effect: () => void): Promise<CallResult> {
  calls.push(name);
  await say.beforeAnswer?.(signal);
  if (say.happens ?? say.result === 'done') effect();
  return say.result;
}
const reading = () => {
  if (!say.readable) throw new Error('unreadable');
};

const port: ModerationPort = {
  async member({ userId }) {
    reading();
    return members.has(userId) ? { timeoutUntil: members.get(userId) ?? null } : null;
  },
  async ban({ userId }) {
    reading();
    const reason = bans.get(userId);
    return reason === undefined ? null : { reason };
  },
  async mayAct() {
    reading();
    return say.may;
  },
  mayUnban: async () => say.may,
  async bans(_, after) {
    reading();
    return [...bans.keys()].filter((id) => BigInt(id) > BigInt(after)).sort((a, b) => Number(a) - Number(b));
  },
  addBan: ({ userId }, { reason, signal }) =>
    act('addBan', signal, () => {
      bans.set(userId, reason);
      members.delete(userId);
    }),
  removeBan: ({ userId }, { signal }) => act('removeBan', signal, () => bans.delete(userId)),
  kick: ({ userId }, { signal }) => act('kick', signal, () => members.delete(userId)),
  setTimeout: ({ userId }, until, { signal }) =>
    act(until ? 'timeout' : 'untimeout', signal, () => members.set(userId, until)),
  async directMessage({ userId }, message) {
    calls.push('message');
    notices.push({ userId, message });
    return say.message();
  },
};

const service = (options: Partial<Parameters<typeof createModerationService>[0]> = {}): ModerationService =>
  createModerationService({
    pool: database.pool('empirebot_bot'),
    authorizer,
    port,
    staff: { tell: async () => true },
    limit: { punishments: 10, windowMinutes: 10 },
    logger,
    now: () => new Date(now),
    ...options,
  });

const staff = (userId = MOD): Staff => ({
  guildId: HERE,
  channelId: null,
  actor: { kind: 'member', userId },
  interaction: { actorRoleIds: ROLES[userId] ? [ROLES[userId]] : [] },
});

let requests = 0;
const request = (kind: PunishmentKind, targetId = MEMBER, extra: Partial<PunishRequest> = {}): PunishRequest => ({
  staff: staff(),
  requestId: `request-${++requests}`,
  kind,
  targetId,
  reason: REASON,
  ...(kind === 'mute' && { durationSeconds: 3600 }),
  notice: ({ number, applied }) => ({ key: applied ? 'told' : 'not_applied', params: { number } }),
  ...extra,
});

const query = async (sql: string, values: unknown[] = []) =>
  (await database.pool('postgres').query(sql, values)).rows as Record<string, unknown>[];
const cases = (columns = 'number, state, closed_as') =>
  query(`SELECT ${columns} FROM empirebot.moderation_case ORDER BY number`);
const audit = () =>
  query(`SELECT actor_id, action, outcome FROM empirebot.audit_event WHERE outcome <> 'denied' ORDER BY id`);
const moduleOn = (enabled: boolean) =>
  query(
    `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled, updated_by) VALUES ($1, 'moderation', $2, $3)`,
    [HERE, enabled, OWNER],
  );
async function inTransaction(work: (tx: DataClient) => Promise<unknown>): Promise<void> {
  const client = await database.pool('empirebot_bot').connect();
  try {
    await client.query('BEGIN');
    await work(client);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}
const suspensions = () => query('SELECT user_id FROM empirebot.staff_suspension');
const refusedWith = (error: string, more: Record<string, unknown> = {}) => ({ ok: false, error, ...more });

/** A case as a stop leaves it: reserved, and nothing known of the call. */
async function pending(kind: 'ban' | 'kick' | 'mute', targetId = MEMBER) {
  const stopped = service({ port: { ...port, addBan: hang, kick: hang, setTimeout: hang } });
  void stopped.punish(request(kind, targetId));
  await expect.poll(() => calls).toContain('hang');
  calls = [];
}
const hang = () => {
  calls.push('hang');
  return new Promise<CallResult>(() => undefined);
};

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { manifests: [coreManifest, manifest] });
  await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', $2)`, [HERE, OWNER]);
  await query(
    `INSERT INTO empirebot.guild_sync (guild_id, state, synced_at, heartbeat_at)
     VALUES ($1, 'fresh', now(), now() + interval '1 hour')`,
    [HERE],
  );
  await query(
    `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions) VALUES
       (1, 1, 'e', 0, 0), (1, 101, 'mod', 1, 0), (1, 102, 'senior', 2, 0), (1, 103, 'bot', 5, 0), (1, 104, 'top', 9, 0)`,
  );
  for (const userId of [OWNER, BOT, MOD, PEER, SENIOR, PLAIN, TOP, UNVERIFIED, MEMBER, ...MANY]) {
    await query('INSERT INTO empirebot.member (guild_id, user_id) VALUES ($1, $2)', [HERE, userId]);
    const role = ROLES[userId];
    if (!role) continue;
    await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, $3)', [
      HERE,
      userId,
      role,
    ]);
  }
  await query(
    `INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
     SELECT $1, role, capability, 'allow' FROM unnest('{101,102}'::bigint[]) AS role, unnest($2::text[]) AS capability`,
    [HERE, manifest.capabilities?.map(({ key }) => key)],
  );
  for (const userId of [OWNER, MOD, PEER, SENIOR, PLAIN]) {
    await query('INSERT INTO empirebot.staff_verification (user_id) VALUES ($1)', [userId]);
  }
  authorizer = createAuthorizer({
    pool: database.pool('empirebot_bot'),
    manifests: [coreManifest, manifest, rulesManifest],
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
  for (const table of [
    'moderation_case',
    'moderation_counter',
    'staff_suspension',
    'guild_module',
    'audit_event',
    'automod_state',
  ]) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  now = Date.now();
  calls = [];
  notices = [];
  lines.length = 0;
  say = { result: 'done', readable: true, may: true, message: async () => true };
  members.clear();
  bans.clear();
  for (const userId of [MOD, PEER, SENIOR, PLAIN, TOP, MEMBER, ...MANY]) members.set(userId, null);
});

describe('a punishment', () => {
  it('sends the message before a ban, and settles the case with its audit row', async () => {
    const outcome = await service().punish(request('ban'));

    expect(outcome).toEqual({ ok: true, number: 1, state: 'applied', messageSent: true, endsAt: null });
    expect(calls).toEqual(['message', 'addBan']);
    expect(bans.get(MEMBER)).toBe(`#1 ${MOD} ${REASON}`);
    expect(await audit()).toEqual([{ actor_id: MOD, action: 'moderation.ban', outcome: 'success' }]);
    expect(lines.join('')).not.toContain(REASON);
  });

  it('sends the message of a mute after the call, and none of a warning calls Discord', async () => {
    await service().punish(request('mute'));
    await service().punish(request('warn'));

    expect(calls).toEqual(['timeout', 'message', 'message']);
    expect(await cases('kind, state, message_sent, closed_at IS NULL AS open')).toEqual([
      { kind: 'mute', state: 'applied', message_sent: true, open: true },
      { kind: 'warn', state: 'applied', message_sent: true, open: false },
    ]);
  });

  it.each<[string, string, string, string]>([
    ['without a grant', PLAIN, MEMBER, 'denied'],
    ['without a recent two-factor verification', UNVERIFIED, MEMBER, 'two_factor_required'],
    ['against oneself', MOD, MOD, 'target_self'],
    ['against the owner', MOD, OWNER, 'target_owner'],
    ['against the bot', MOD, BOT, 'target_bot'],
    ['against an equal', MOD, PEER, 'target_above_you'],
    ['against a member above the actor', MOD, SENIOR, 'target_above_you'],
    ['against a member above the bot', OWNER, TOP, 'target_above_bot'],
  ])('is refused %s, with no case, message or call', async (_, actor, target, reason) => {
    for (const kind of ['ban', 'kick', 'mute', 'warn'] as const) {
      const outcome = await service().punish(request(kind, target, { staff: staff(actor) }));

      expect(outcome).toEqual(refusedWith('not_allowed', { reasonKey: `errors.${reason}` }));
    }
    expect([calls, await cases()]).toEqual([[], []]);
  });

  it('asks for the role again after the reads, so that one demoted meanwhile does nothing', async () => {
    const demoting: ModerationPort = {
      ...port,
      async member(person) {
        // The interaction still lists the role.
        await query('DELETE FROM empirebot.member_role WHERE user_id = $1', [MOD]);
        return port.member(person);
      },
    };
    try {
      const outcome = await service({ port: demoting }).punish(request('ban'));

      expect(outcome).toEqual(refusedWith('not_allowed', { reasonKey: 'errors.denied' }));
      expect([calls, await cases()]).toEqual([[], []]);
    } finally {
      await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, 101)', [HERE, MOD]);
    }
  });

  it('is refused while the mirror is not fresh', async () => {
    await query(`UPDATE empirebot.guild_sync SET heartbeat_at = now() - interval '1 hour'`);
    try {
      expect(await service().punish(request('ban'))).toMatchObject({ reasonKey: 'errors.permissions_unavailable' });
    } finally {
      await query(`UPDATE empirebot.guild_sync SET heartbeat_at = now() + interval '1 hour'`);
    }
    expect([calls, await cases()]).toEqual([[], []]);
  });

  it.each(['', '   ', 'two\nlines', 'a\u2028b', 'x'.repeat(513)])('refuses the reason %j', async (reason) => {
    expect(await service().punish(request('ban', MEMBER, { reason }))).toEqual(refusedWith('invalid_reason'));
    expect(await cases()).toEqual([]);
  });

  it('needs a member, except for a ban, which sends no message to someone who is not there', async () => {
    for (const kind of ['kick', 'mute', 'warn'] as const) {
      expect(await service().punish(request(kind, ABSENT))).toEqual(refusedWith('not_in_server'));
    }

    expect(await service().punish(request('ban', ABSENT))).toMatchObject({ state: 'applied', messageSent: null });
    expect(calls).toEqual(['addBan']);
  });

  it('writes nothing when the bot may not act or Discord cannot be read', async () => {
    say.may = false;
    expect(await service().punish(request('ban'))).toEqual(refusedWith('bot_cannot'));
    say.readable = false;
    expect(await service().punish(request('ban'))).toEqual(refusedWith('discord_unavailable'));

    expect([calls, await cases()]).toEqual([[], []]);
  });

  it.each([
    ['closed', () => Promise.resolve(false)],
    ['failing', () => Promise.reject(new Error('no'))],
    ['hanging', () => new Promise<boolean>(() => undefined)],
  ])('is not blocked by a direct message that is %s', async (_, message) => {
    say.message = message;

    const outcome = await service({ messageLimitMs: 20 }).punish(request('ban'));

    expect(outcome).toMatchObject({ state: 'applied', messageSent: false });
    expect(calls).toEqual(['message', 'addBan']);
  });

  it('fails when Discord refuses it, and tells whoever got the message that it was not applied', async () => {
    say.result = 'refused';

    expect(await service().punish(request('ban'))).toMatchObject({ state: 'failed' });

    expect(notices.map(({ message }) => message.key)).toEqual(['told', 'not_applied']);
    expect(await cases('state, closed_at IS NOT NULL AS closed')).toEqual([{ state: 'failed', closed: true }]);
    expect(await audit()).toMatchObject([{ outcome: 'failure' }]);
  });

  it.each<[CallResult, string]>([
    ['refused', 'failed'],
    ['unknown', 'unknown'],
  ])('says nothing of a message for a mute whose call ended %s, as none was tried', async (result, state) => {
    say.result = result;

    expect(await service().punish(request('mute'))).toMatchObject({ state, messageSent: null });
    expect(notices).toEqual([]);
  });

  it.each(['not_found', 'unknown'] as const)('leaves a kick unknown, never failed, after %s', async (result) => {
    say.result = result;

    expect(await service().punish(request('kick'))).toMatchObject({ state: 'unknown' });
    expect(calls).toEqual(['message', 'kick']);
  });

  it.each<[string, boolean, boolean, Record<string, unknown>]>([
    ['finds it done', true, true, { state: 'applied', closed_as: null }],
    ['finds it absent', false, true, { state: 'unknown', closed_as: 'not_found' }],
    ['cannot read, and leaves it to recovery', false, false, { state: 'pending', closed_as: null }],
  ])('after a ban with no answer, %s', async (_, happens, readable, row) => {
    Object.assign(say, { result: 'unknown', happens });
    say.beforeAnswer = async () => {
      say.readable = readable;
    };

    await service().punish(request('ban'));

    expect(await cases('state, closed_as')).toEqual([row]);
    expect(calls.filter((name) => name === 'addBan')).toHaveLength(1);
  });

  it('aborts a call that the limit of time passed', async () => {
    let aborted = false;
    say.result = 'unknown';
    say.beforeAnswer = (signal) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve((aborted = true)), { once: true }));

    await service({ callLimitMs: 20 }).punish(request('ban'));

    expect(aborted).toBe(true);
  });

  it('leaves a case that was settled while its call was out', async () => {
    const one = service();
    say.beforeAnswer = () => one.recover(0);

    expect(await one.punish(request('ban'))).toMatchObject({ state: 'unknown' });

    expect(await cases()).toEqual([{ number: 1, state: 'unknown', closed_as: 'not_found' }]);
    expect(await audit()).toHaveLength(1);
  });

  it('answers a repeated request with its case, and calls once', async () => {
    const one = request('kick');
    await service().punish(one);
    calls = [];

    expect(await service().punish(one)).toMatchObject({ ok: true, number: 1 });
    expect([calls, (await cases()).length]).toEqual([[], 1]);
  });

  it('makes one case, message and call when two staff ban one member at once', async () => {
    let release: (sent: boolean) => void = () => undefined;
    say.message = () => new Promise((resolve) => (release = resolve));
    const first = service().punish(request('ban'));
    await expect.poll(() => calls).toEqual(['message']);

    const second = await service().punish(request('ban', MEMBER, { staff: staff(PEER) }));
    release(true);
    await first;

    expect(second).toEqual(refusedWith('in_progress', { caseNumber: 1 }));
    expect(calls).toEqual(['message', 'addBan']);
  });

  it('refuses a second ban while Discord shows the first, and replaces one lifted by hand', async () => {
    await service().punish(request('ban'));
    expect(await service().punish(request('ban'))).toEqual(refusedWith('already', { caseNumber: 1 }));

    bans.delete(MEMBER);
    expect(await service().punish(request('ban'))).toMatchObject({ ok: true, number: 2 });

    expect(await cases('number, closed_as')).toEqual([
      { number: 1, closed_as: 'lifted_by_hand' },
      { number: 2, closed_as: null },
    ]);
  });
});

describe('a temporary ban', () => {
  const day = 86_400_000;
  const temporary = () => request('ban', MEMBER, { durationSeconds: 86_400 });

  it('ends a duration after its reservation, and a ban without one has no end', async () => {
    expect(await service().punish(temporary())).toMatchObject({ endsAt: new Date(now + day) });
    expect(await service().punish(request('ban', '1000'))).toMatchObject({ endsAt: null });

    const ends = await cases('ends_at');
    expect(ends).toEqual([{ ends_at: new Date(now + day) }, { ends_at: null }]);
    const own = (await moderationData.export({ db: database.pool('empirebot_bot') } as never, { guildId: HERE, userId: '1000' })) as readonly ExportSection[];
    expect(own[0]?.records[0]).toMatchObject({ endsAt: null });
  });

  it('is refused over a ban that no case accounts for, where a permanent one is not', async () => {
    bans.set(MEMBER, 'by hand');

    expect(await service().punish(temporary())).toEqual(refusedWith('banned_outside'));
    expect([calls, await cases()]).toEqual([[], []]);
    expect(await service().punish(request('ban'))).toMatchObject({ state: 'applied' });
  });

  it('is refused while the ban state cannot be read', async () => {
    const down: ModerationPort = { ...port, ban: () => Promise.reject(new Error('unreadable')) };

    expect(await service({ port: down }).punish(temporary())).toEqual(refusedWith('discord_unavailable'));
    expect(await cases()).toEqual([]);
  });

  it.each([
    ['', false],
    [', also once the member erased their data', true],
  ])('is lifted by the job after its end, and shows so in history and export%s', async (_, erased) => {
    await service().punish(request('ban', MEMBER, { durationSeconds: 3600 }));
    if (erased) await inTransaction((tx) => eraseFromCases(tx, { guildId: HERE, userId: MEMBER }, new Date(now)));
    now += 3_600_000 - 1;
    await (await service().expire(new AbortController().signal)).told;
    expect(bans.has(MEMBER)).toBe(true);
    now += 1;

    await (await service().expire(new AbortController().signal)).told;

    expect(bans.has(MEMBER)).toBe(false);
    const history = await service().history(staff(PEER), MEMBER, 1);
    expect(history.ok && history.cases).toMatchObject([{ closedAs: 'expired', endsAt: new Date(now) }]);
    const own = (await moderationData.export({ db: database.pool('empirebot_bot') } as never, { guildId: HERE, userId: MEMBER })) as readonly ExportSection[];
    expect(own[0]?.records[0]).toMatchObject({ closedAs: 'expired', endsAt: new Date(now) });
    const rows = await query(
      `SELECT target_id FROM empirebot.audit_event WHERE actor_id = 'moderation.expiry' AND outcome = 'success'`,
    );
    expect(rows).toEqual([{ target_id: erased ? null : MEMBER }]);
  });
});

describe('a failure', () => {
  const thrown = () => Promise.reject(new Error('unreadable'));

  it('takes a call that throws as one with no answer', async () => {
    const throwing = service({ port: { ...port, addBan: thrown } });

    expect(await throwing.punish(request('ban'))).toMatchObject({ state: 'unknown' });
    expect(await cases('state, closed_as')).toEqual([{ state: 'unknown', closed_as: 'not_found' }]);
  });

  it('to read the ban refuses a second one and its undo, and closes nothing', async () => {
    await service().punish(request('ban'));
    const unreadable = service({ port: { ...port, ban: thrown } });

    expect(await unreadable.punish(request('ban'))).toEqual(refusedWith('discord_unavailable'));
    expect(await unreadable.undo({ staff: staff(), kind: 'ban', targetId: MEMBER, reason: 'why' })).toEqual(
      refusedWith('discord_unavailable'),
    );
    expect(await cases('closed_as')).toEqual([{ closed_as: null }]);
  });

  it('closes a mute whose end passed as expired, before a new one', async () => {
    await service().punish(request('mute'));
    now += 2 * 3_600_000;

    expect(await service().punish(request('mute'))).toMatchObject({ ok: true, number: 2 });
    expect(await cases('closed_as')).toEqual([{ closed_as: 'expired' }, { closed_as: null }]);
  });

  it('to settle one case is logged, and the next recovery tries it again', async () => {
    await pending('ban');
    await query('REVOKE UPDATE ON empirebot.moderation_case FROM empirebot_bot');
    try {
      await service().recover(0);
    } finally {
      await query('GRANT UPDATE ON empirebot.moderation_case TO empirebot_bot');
    }

    expect(lines.join('')).toContain('moderation.case_not_checked');
    expect(await cases('state')).toEqual([{ state: 'pending' }]);
  });

  /** The deletion of "my data" of whoever made the case, less than a day after they did. */
  const authorErases = () => inTransaction((tx) => eraseFromCases(tx, { guildId: HERE, userId: MOD }, new Date(now)));
  const byTheBot = (outcome: string) => [{ actor_id: 'moderation.recovery', action: 'moderation.ban', outcome }];

  it('leaves the audit row of a case whose author erased their data to the bot', async () => {
    await pending('ban');
    await authorErases();

    await service().recover(0);

    expect(await audit()).toEqual(byTheBot('failure'));
  });

  it('names neither the member nor the reason once the member erased their data', async () => {
    await pending('ban');
    await inTransaction((tx) => eraseFromCases(tx, { guildId: HERE, userId: MEMBER }, new Date(now)));

    await service().recover(0);

    const row = await query(
      `SELECT target_kind, target_id, reason, detail->>'case' AS "case"
         FROM empirebot.audit_event WHERE action = 'moderation.ban'`,
    );
    expect(row).toEqual([{ target_kind: null, target_id: null, reason: null, case: '1' }]);
  });

  it('does so too when they erase it while the call is out', async () => {
    say.beforeAnswer = authorErases;

    await service().punish(request('ban'));

    expect(await audit()).toEqual(byTheBot('success'));
  });
});

describe('the number of a case', () => {
  it('leaves no gap when the writing of one is rolled back', async () => {
    await query(`ALTER TABLE empirebot.moderation_case ADD CONSTRAINT refused_by_test CHECK (reason <> 'refused')`);
    try {
      await expect(service().punish(request('warn', MEMBER, { reason: 'refused' }))).rejects.toThrow();
    } finally {
      await query('ALTER TABLE empirebot.moderation_case DROP CONSTRAINT refused_by_test');
    }

    expect(await service().punish(request('warn'))).toMatchObject({ number: 1 });
  });
});

describe('the limit', () => {
  const kicks = async (count: number, actor = MOD, options = {}) => {
    const outcomes = [];
    for (const target of MANY.slice(0, count)) {
      outcomes.push(await service(options).punish(request('kick', target, { staff: staff(actor) })));
      members.set(target, null);
    }
    return outcomes;
  };
  const over = (target = MEMBER, actor = MOD) => service().punish(request('kick', target, { staff: staff(actor) }));

  it('lets exactly as many as it says through, whatever runs together, and suspends', async () => {
    const outcomes = await Promise.all(MANY.slice(0, 20).map((target) => service().punish(request('ban', target))));

    expect(outcomes.filter(({ ok }) => ok)).toHaveLength(10);
    expect((await cases('number')).map(({ number }) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await suspensions()).toEqual([{ user_id: MOD }]);
    expect(await over()).toMatchObject({ reasonKey: 'errors.actor_suspended' });
  });

  it('counts bans and kicks of the window, to its edge', async () => {
    await kicks(10);
    now += 10 * 60_000;

    expect(await over()).toMatchObject({ ok: true });
  });

  it('refuses just before the window passed, and says who asked is now suspended', async () => {
    await kicks(10);
    now += 10 * 60_000 - 1;

    expect(await over()).toEqual(refusedWith('limit_suspended'));
  });

  it('counts again from a lift', async () => {
    await kicks(10);
    await over();
    now += 1000;
    await query('UPDATE empirebot.staff_suspension SET lifted_at = $1', [new Date(now)]);
    now += 1000;

    expect(await over()).toMatchObject({ ok: true });
  });

  it('refuses the owner over it, and never suspends them', async () => {
    await kicks(10, OWNER);

    for (let at = 0; at < 2; at += 1) expect(await over(MEMBER, OWNER)).toEqual(refusedWith('limit_reached'));
    expect(await suspensions()).toEqual([{ user_id: OWNER }]);
  });

  describe('when the server changes owner', () => {
    const ownedBy = (userId: string) => query('UPDATE empirebot.guild SET owner_id = $2 WHERE id = $1', [HERE, userId]);
    const marks = () =>
      query('SELECT suspends, announced_at IS NULL AS untold FROM empirebot.staff_suspension WHERE user_id = $1', [MOD]);
    afterEach(() => ownedBy(OWNER));

    it('suspends a former owner only once they go over it again, in the same window too', async () => {
      await ownedBy(MOD);
      await kicks(10);
      await over();
      expect(await marks()).toEqual([{ suspends: false, untold: true }]);
      await query('UPDATE empirebot.staff_suspension SET announced_at = now()');

      await ownedBy(OWNER);
      expect(await service().punish(request('warn'))).toMatchObject({ ok: true });
      now += 1000;

      expect(await over()).toEqual(refusedWith('limit_suspended'));
      expect(await marks()).toEqual([{ suspends: true, untold: true }]);
    });

    it('keeps the suspension of whoever was owner for a while, whatever they went over then', async () => {
      await kicks(10);
      await over();
      await ownedBy(MOD);
      now += 11 * 60_000;
      await kicks(10);
      expect(await over()).toEqual(refusedWith('limit_reached'));

      await ownedBy(OWNER);

      expect(await marks()).toMatchObject([{ suspends: true }]);
      expect(await over()).toMatchObject({ reasonKey: 'errors.actor_suspended' });
    });
  });

  it('refuses the 31st case of any kind, without suspending', async () => {
    for (let at = 0; at < 30; at += 1) await service().punish(request('warn'));

    expect(await service().punish(request('warn'))).toEqual(refusedWith('limit_reached'));
    expect(await suspensions()).toEqual([]);
  });

  it('lets a higher limit of punishments raise that one too', async () => {
    const limit = { punishments: 40, windowMinutes: 10 };
    for (let at = 0; at < 31; at += 1) await service({ limit }).punish(request('warn'));

    expect(await cases('number')).toHaveLength(31);
  });

  it('is not escaped by erasing one’s data and verifying again, and the author is gone a day later', async () => {
    for (const target of MANY.slice(0, 10)) await service().punish(request('ban', target));

    // What the deletion of "my data" does to the cases and to the verification of who asked for it.
    await inTransaction((tx) => eraseFromCases(tx, { guildId: HERE, userId: MOD }, new Date(now)));
    await query('DELETE FROM empirebot.staff_verification WHERE user_id = $1', [MOD]);
    await query('INSERT INTO empirebot.staff_verification (user_id) VALUES ($1)', [MOD]);

    expect(await over()).toEqual(refusedWith('limit_suspended'));
    expect(await suspensions()).toEqual([{ user_id: MOD }]);
    const history = await service().history(staff(PEER), String(MANY[0]), 1);
    expect(history.ok && history.cases.map(({ authorId }) => authorId)).toEqual([null]);

    await inTransaction((tx) => purgeCases(tx, new Date(now + 25 * 3_600_000)));
    expect(await query('SELECT DISTINCT author_id FROM empirebot.moderation_case')).toEqual([{ author_id: null }]);
  });

  it('does not count an undo', async () => {
    await kicks(8);
    await service().punish(request('ban'));
    await service().undo({ staff: staff(), kind: 'ban', targetId: MEMBER, reason: REASON });

    expect(await over('1039')).toMatchObject({ ok: true });
  });
});

describe('recovery', () => {
  it.each<[string, 'ban' | 'mute' | 'kick', () => void, Record<string, unknown>]>([
    ['our ban', 'ban', () => bans.set(MEMBER, `#1 ${MOD} ${REASON}`), { state: 'applied', closed_as: null }],
    ['a ban made by hand meanwhile', 'ban', () => bans.set(MEMBER, 'by hand'), { state: 'unknown', closed_as: null }],
    ['no ban', 'ban', () => undefined, { state: 'unknown', closed_as: 'not_found' }],
    ['our timeout', 'mute', () => members.set(MEMBER, new Date(now + 3_600_500)), { state: 'applied', closed_as: null }],
    ['another timeout', 'mute', () => members.set(MEMBER, new Date(now + 60_000)), { state: 'unknown', closed_as: null }],
    ['a kick', 'kick', () => members.delete(MEMBER), { state: 'unknown', closed_as: null }],
  ])('settles from what Discord shows: %s', async (_, kind, discord, row) => {
    await pending(kind);
    discord();

    await service().recover(0);

    expect(await cases('state, closed_as')).toEqual([row]);
    expect(calls).toEqual([]);
    expect(await audit()).toHaveLength(1);
  });

  it('leaves a young case alone, and one it cannot read', async () => {
    await pending('ban');
    await service().recover(120_000);
    say.readable = false;
    await service().recover(0);

    expect(await cases('state')).toEqual([{ state: 'pending' }]);
  });

  it('keeps a pending case from a second punishment or an undo, until it is old', async () => {
    await pending('ban');

    expect(await service().punish(request('ban'))).toEqual(refusedWith('in_progress', { caseNumber: 1 }));
    expect(await service().undo({ staff: staff(), kind: 'ban', targetId: MEMBER, reason: REASON })).toEqual(
      refusedWith('in_progress', { caseNumber: 1 }),
    );

    now += 120_000;
    expect(await service().punish(request('ban'))).toMatchObject({ ok: true, number: 2 });
    expect(await cases('number, state, closed_as')).toMatchObject([
      { number: 1, state: 'unknown', closed_as: 'not_found' },
      { number: 2 },
    ]);
  });
});

describe('an undo', () => {
  const unban = (actor = MOD) => service().undo({ staff: staff(actor), kind: 'ban', targetId: MEMBER, reason: 'why' });
  const closing = () => cases('closed_as, undo_by');
  const banned = async () => {
    await service().punish(request('ban'));
    calls = [];
  };

  it('lifts the ban the bot made, with who asked and why', async () => {
    await banned();

    expect(await unban(PEER)).toEqual({ ok: true, number: 1, alreadyGone: false });

    expect(calls).toEqual(['removeBan']);
    expect(await closing()).toEqual([{ closed_as: 'lifted', undo_by: PEER }]);
    expect((await audit()).at(-1)).toEqual({ actor_id: PEER, action: 'moderation.ban', outcome: 'success' });
  });

  it.each<[string, () => void, string]>([
    ['the bot may not act', () => (say.may = false), 'bot_cannot'],
    ['Discord cannot be read', () => (say.readable = false), 'discord_unavailable'],
  ])('is not asked of Discord when %s', async (_, change, error) => {
    await banned();
    change();

    expect(await unban()).toEqual(refusedWith(error));
    expect([calls, await closing()]).toEqual([[], [{ closed_as: null, undo_by: null }]]);
  });

  it('is asked of Discord once at a time', async () => {
    await banned();
    let release: () => void = () => undefined;
    say.beforeAnswer = () => new Promise((resolve) => (release = () => resolve(null)));
    const one = service();
    const undoing = () => one.undo({ staff: staff(), kind: 'ban', targetId: MEMBER, reason: 'why' });
    const first = undoing();
    await expect.poll(() => calls).toEqual(['removeBan']);

    expect(await undoing()).toEqual(refusedWith('in_progress', { caseNumber: 1 }));
    release();
    expect(await first).toMatchObject({ ok: true });
  });

  it('of an old pending case settles it first', async () => {
    await pending('ban');
    now += 120_000;

    expect(await unban()).toEqual(refusedWith('no_open_case'));
    expect(await cases('state, closed_as')).toEqual([{ state: 'unknown', closed_as: 'not_found' }]);
  });

  it('needs an open case', async () => {
    bans.set(MEMBER, 'by hand');

    expect(await unban()).toEqual(refusedWith('no_open_case'));
    expect(calls).toEqual([]);
  });

  it('closes a ban already gone as lifted by hand, without a call', async () => {
    await banned();
    bans.delete(MEMBER);

    expect(await unban()).toMatchObject({ alreadyGone: true });
    expect([calls, await closing()]).toEqual([[], [{ closed_as: 'lifted_by_hand', undo_by: null }]]);
  });

  it.each<[string, CallResult, Record<string, unknown>, Record<string, unknown>]>([
    ['"unknown ban"', 'not_found', { closed_as: 'lifted', undo_by: MOD }, { ok: true }],
    ['a refusal', 'refused', { closed_as: null, undo_by: null }, refusedWith('discord_refused')],
    ['no answer', 'unknown', { closed_as: null, undo_by: MOD }, refusedWith('unconfirmed')],
  ])('of a ban ends right after %s', async (_, result, row, outcome) => {
    await banned();
    say.result = result;

    expect(await unban()).toMatchObject(outcome);
    expect(await closing()).toEqual([row]);
  });

  it('that stopped half way names who asked, once the ban is found gone', async () => {
    await banned();
    Object.assign(say, { result: 'unknown' });
    await unban(PEER);
    bans.delete(MEMBER);
    await moduleOn(true);

    await service().reconcile();

    expect(await closing()).toEqual([{ closed_as: 'lifted', undo_by: PEER }]);
    expect((await audit()).at(-1)).toMatchObject({ actor_id: PEER, outcome: 'success' });
  });
});

describe('a muted member who left', () => {
  const unmute = () => service().undo({ staff: staff(), kind: 'mute', targetId: MEMBER, reason: 'why' });
  const standing = () => cases('state, closed_as, undo_by');
  const open = [{ state: 'applied', closed_as: null, undo_by: null }];
  const mutedAndGone = async () => {
    await service().punish(request('mute'));
    members.delete(MEMBER);
    await moduleOn(true);
    calls = [];
  };
  /** As Discord has them on return: still timed out. */
  const back = () => members.set(MEMBER, new Date(now + 3_600_000));

  it('keeps the case through the reconciliation, an unmute and a new mute, and can be unmuted on return', async () => {
    await mutedAndGone();

    await service().reconcile();
    expect(await unmute()).toEqual(refusedWith('not_in_server'));
    expect(await service().punish(request('mute'))).toEqual(refusedWith('not_in_server'));
    expect([calls, await standing()]).toEqual([[], open]);

    back();
    expect(await service().punish(request('mute'))).toEqual(refusedWith('already', { caseNumber: 1 }));
    expect(await unmute()).toEqual({ ok: true, number: 1, alreadyGone: false });
    expect(calls).toEqual(['untimeout']);
  });

  it('keeps the case when they leave just before the call to unmute', async () => {
    await service().punish(request('mute'));
    say.result = 'not_found';

    expect(await unmute()).toEqual(refusedWith('not_in_server'));

    expect(await standing()).toEqual(open);
  });

  it('keeps a pending case open as unknown, for when they are back', async () => {
    await pending('mute');
    members.delete(MEMBER);

    await service().recover(0);

    expect(await cases('state, closed_as')).toEqual([{ state: 'unknown', closed_as: null }]);
    back();
    expect(await service().punish(request('mute'))).toEqual(refusedWith('already', { caseNumber: 1 }));
  });

  it('has the case closed as expired once its end passed', async () => {
    await mutedAndGone();
    now += 3_600_000;

    await service().reconcile();

    expect(await cases('closed_as')).toEqual([{ closed_as: 'expired' }]);
  });
});

describe('reconciliation', () => {
  it('closes what was lifted by hand, and applies nothing again', async () => {
    await service().punish(request('ban'));
    await service().punish(request('mute', '1000'));
    bans.clear();
    members.set('1000', null);
    await moduleOn(true);
    calls = [];

    await service().reconcile();

    expect(await cases('closed_as')).toEqual([{ closed_as: 'lifted_by_hand' }, { closed_as: 'lifted_by_hand' }]);
    expect(calls).toEqual([]);
  });

  it('reads no more bans of a server after one it cannot read, and goes on to its mutes', async () => {
    await service().punish(request('ban', '1000'));
    await service().punish(request('ban', '1001'));
    await service().punish(request('mute'));
    members.set(MEMBER, null);
    await moduleOn(true);
    let reads = 0;
    const down: ModerationPort = {
      ...port,
      async bans() {
        reads += 1;
        throw new Error('unreadable');
      },
    };

    await service({ port: down }).reconcile();

    expect(reads).toBe(1);
    expect(await cases('kind, closed_as')).toEqual([
      { kind: 'ban', closed_as: null },
      { kind: 'ban', closed_as: null },
      { kind: 'mute', closed_as: 'lifted_by_hand' },
    ]);
  });

  it('never closes a pending case as lifted by hand', async () => {
    await pending('ban');
    await moduleOn(true);

    await service().reconcile();

    expect(await cases('state, closed_as')).toEqual([{ state: 'pending', closed_as: null }]);
  });

  it('closes nothing when Discord cannot be read', async () => {
    await service().punish(request('ban'));
    bans.clear();
    say.readable = false;

    await service().reconcile();

    expect(await cases('closed_as')).toEqual([{ closed_as: null }]);
  });

  it('closes what was lifted by hand while the module is off', async () => {
    await service().punish(request('ban'));
    bans.clear();
    await moduleOn(false);

    await service().reconcile();

    expect(await cases('closed_as')).toEqual([{ closed_as: 'lifted_by_hand' }]);
  });

  /** Three bans, for the users 1000 to 1002, and a list given in pages that ends where the test says. */
  async function paged(pages: Record<string, string[] | Error>) {
    for (const target of ['1000', '1001', '1002']) await service().punish(request('ban', target));
    const asked: string[] = [];
    const single: string[] = [];
    const listing: ModerationPort = {
      ...port,
      async bans(_, after) {
        asked.push(after);
        const page = pages[after] ?? [];
        if (page instanceof Error) throw page;
        return page;
      },
      ban: (person) => {
        single.push(person.userId);
        return port.ban(person);
      },
    };
    await service({ port: listing }).reconcile();
    const closed = (await cases('closed_as')).map(({ closed_as }) => closed_as);
    return { asked, single, closed };
  }
  // 1000 ids: a full page, so that more is asked for.
  const full = (last: number) => Array.from({ length: 1000 }, (_, at) => String(last - 999 + at));

  it('reads the ban list in pages, and asks for the single ban of whoever a page leaves out', async () => {
    const outcome = await paged({ '999': full(1000), '1000': ['1001'] });

    // 1001 is listed in the second page; 1002 is not, and Discord still holds that ban.
    expect(outcome).toEqual({ asked: ['999', '1000'], single: ['1002'], closed: [null, null, null] });
  });

  it('closes the ban lifted by hand among those listed', async () => {
    for (const target of ['1000', '1001']) await service().punish(request('ban', target));
    bans.delete('1001');

    await service().reconcile();

    expect(await cases('closed_as')).toEqual([{ closed_as: null }, { closed_as: 'lifted_by_hand' }]);
  });

  it('keeps open a ban that a short page leaves out and Discord still holds', async () => {
    const outcome = await paged({ '999': [] });

    expect(outcome).toEqual({ asked: ['999'], single: ['1000', '1001', '1002'], closed: [null, null, null] });
  });

  it('closes nothing above a page that failed', async () => {
    const outcome = await paged({ '999': full(1000), '1000': new Error('unreadable') });

    expect(outcome).toMatchObject({ asked: ['999', '1000'], single: [], closed: [null, null, null] });
  });

  it('closes a pending mute, whose member left and came back without it, as not found', async () => {
    await pending('mute');
    members.delete(MEMBER);
    await service().recover(0);
    members.set(MEMBER, null);

    await service().reconcile();

    expect(await cases('state, closed_as')).toEqual([{ state: 'unknown', closed_as: 'not_found' }]);
  });
});

describe('unwarn', () => {
  const unwarn = (number: number, actor = MOD) =>
    service().voidWarning({ staff: staff(actor), number, reason: 'why' });

  it('voids a warning once', async () => {
    await service().punish(request('warn'));

    expect(await unwarn(1, PEER)).toMatchObject({ ok: true });
    expect(await unwarn(1)).toEqual(refusedWith('no_open_case'));
    expect(await cases('closed_as, undo_by')).toEqual([{ closed_as: 'voided', undo_by: PEER }]);
  });

  it('is refused on one’s own warning and on a member above, and needs a warning', async () => {
    await service().punish(request('warn', PEER, { staff: staff(SENIOR) }));
    await service().punish(request('warn', SENIOR, { staff: staff(OWNER) }));
    await service().punish(request('kick'));

    expect(await unwarn(1, PEER)).toMatchObject({ reasonKey: 'errors.target_self' });
    expect(await unwarn(2)).toMatchObject({ reasonKey: 'errors.target_above_you' });
    for (const number of [3, 9]) expect(await unwarn(number)).toEqual(refusedWith('no_such_case'));
  });
});

describe('the history', () => {
  it('gives 5 cases a page, newest first, with totals, and audits the read', async () => {
    for (let at = 0; at < 6; at += 1) await service().punish(request('warn'));
    await query('DELETE FROM empirebot.audit_event');

    const history = await service().history(staff(), MEMBER, 1);

    expect(history).toMatchObject({ ok: true, totals: { warn: 6 } });
    expect(history.ok && history.cases.map(({ number, authorId }) => [number, authorId])).toEqual(
      [6, 5, 4, 3, 2].map((number) => [number, MOD]),
    );
    expect(await audit()).toEqual([{ actor_id: MOD, action: 'moderation.history', outcome: 'success' }]);
  });

  it('hides the author from staff reading their own, and needs the capability', async () => {
    await service().punish(request('warn', PEER, { staff: staff(SENIOR) }));

    const own = await service().history(staff(PEER), PEER, 1);

    expect(own.ok && own.cases.map(({ authorId }) => authorId)).toEqual([null]);
    expect(await service().history(staff(PLAIN), PEER, 1)).toMatchObject({ reasonKey: 'errors.denied' });
  });
});

describe('a punishment by a rule', () => {
  let told: StaffNotice[];
  // Without the row of the switch these tests write.
  const punishmentsAudited = async () => (await audit()).filter(({ action }) => String(action).startsWith('moderation.'));
  const rules = (options: Partial<Parameters<typeof createModerationService>[0]> = {}) =>
    service({
      staff: { tell: async (_, notices) => (told.push(...notices), true) },
      limit: { punishments: 10, windowMinutes: 10, rules: 2 },
      ...options,
    });

  let messages = 0;
  const found = (kind: 'mute' | 'ban' = 'mute', targetId = MEMBER, extra: Partial<RulePunishment> = {}): RulePunishment => ({
    guildId: HERE,
    channelId: null,
    rule: kind === 'ban' ? 'lab.bait' : 'lab.flood',
    targetId,
    message: { id: String(1_300_000_000_000_000_000n + BigInt((messages += 1))), postedAt: new Date(now) },
    kind,
    durationSeconds: 600,
    reason: REASON,
    notice: ({ number }) => ({ key: 'told', params: { number } }),
    ...extra,
  });

  beforeEach(async () => {
    told = [];
    await moduleOn(true);
  });

  it('makes a case with its rule and no author, named to Discord and audited as the rule', async () => {
    const outcome = await rules().punishByRule(found('ban'));

    expect(outcome).toMatchObject({ ok: true, number: 1, state: 'applied' });
    expect(bans.get(MEMBER)).toBe(`#1 lab.bait ${REASON}`);
    expect(await cases('rule, author_id, ends_at IS NOT NULL AS ends')).toEqual([
      { rule: 'lab.bait', author_id: null, ends: true },
    ]);
    expect(await punishmentsAudited()).toEqual([{ actor_id: 'lab.bait', action: 'moderation.ban', outcome: 'success' }]);
    expect(told).toEqual([{ problem: 'punished_ban', rule: 'lab.bait', number: 1, memberId: MEMBER }]);
  });

  it.each<[string, Partial<RulePunishment>]>([
    ['the server owner', { targetId: OWNER }],
    ['the bot', { targetId: BOT }],
    ['someone above the bot', { targetId: TOP }],
    ['a rule that did not declare the capability', { kind: 'ban', rule: 'lab.flood' }],
    ['a rule nobody declared', { rule: 'lab.other' }],
  ])('is refused against %s, with nothing asked of Discord', async (_, extra) => {
    const outcome = await rules().punishByRule(found(extra.kind ?? 'mute', MEMBER, extra));

    expect(outcome).toMatchObject({ ok: false, error: 'not_allowed' });
    expect([calls, await cases()]).toEqual([[], []]);
  });

  it('is refused against staff, by permission or by grant, and against a role nobody can resolve', async () => {
    const [byPermission, byGrant, byUnknown, plain] = MANY.slice(30, 34) as [string, string, string, string];
    await query(
      `INSERT INTO empirebot.guild_role (guild_id, role_id, name, position, permissions) VALUES
         (1, 201, 'kicks', 1, 2), (1, 202, 'warns', 1, 0), (1, 203, 'colour', 1, 0)`,
    );
    await query(`INSERT INTO empirebot.permission_grant (guild_id, role_id, capability, effect)
                 VALUES (1, 202, 'moderation.warn', 'allow')`);
    for (const [userId, roleId] of [[byPermission, 201], [byGrant, 202], [byUnknown, 299], [plain, 203]]) {
      await query('INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES ($1, $2, $3)', [
        HERE,
        userId,
        roleId,
      ]);
    }
    try {
      for (const userId of [byPermission, byGrant, MOD]) {
        expect(await rules().punishByRule(found('mute', userId))).toEqual({ ok: false, error: 'target_staff' });
      }
      // Refused already by the hierarchy, which cannot place the member.
      expect(await rules().punishByRule(found('mute', byUnknown))).toMatchObject({ error: 'not_allowed' });
      expect(await authorizer.isStaff(HERE, byUnknown)).toBe(true);
      expect([calls, await cases()]).toEqual([[], []]);
      expect(await rules().punishByRule(found('mute', plain))).toMatchObject({ ok: true });
    } finally {
      await query('DELETE FROM empirebot.member_role WHERE role_id > 200');
      await query('DELETE FROM empirebot.permission_grant WHERE role_id > 200');
      await query('DELETE FROM empirebot.guild_role WHERE role_id > 200');
    }
  });

  it.each([
    ['is made staff', 'INSERT INTO empirebot.member_role (guild_id, user_id, role_id) VALUES (1, 40, 101)', 'target_staff'],
    ['is lost to a stale mirror', `UPDATE empirebot.guild_sync SET state = 'stale'`, 'not_allowed'],
  ])('asks again after reading Discord: the member who %s meanwhile is left alone', async (_, change, error) => {
    const slow: ModerationPort = {
      ...port,
      member: async (person) => {
        await query(change);
        return port.member(person);
      },
    };
    try {
      expect(await rules({ port: slow }).punishByRule(found())).toMatchObject({ ok: false, error });
      expect([calls, await cases()]).toEqual([[], []]);
    } finally {
      await query('DELETE FROM empirebot.member_role WHERE user_id = 40');
      await query(`UPDATE empirebot.guild_sync SET state = 'fresh'`);
    }
  });

  it('takes no origin of the moderation module for a rule, such as that of the expiry', async () => {
    const outcome = await rules().punishByRule(found('ban', MEMBER, { rule: 'moderation.expiry' }));

    expect(outcome).toEqual({ ok: false, error: 'not_allowed', reasonKey: 'errors.denied' });
    expect([calls, await cases()]).toEqual([[], []]);
  });

  it('tells again of a refusal over the limit that staff did not hear', async () => {
    let heard = false;
    const punishments = rules({ staff: { tell: async (_, more) => (told.push(...more), heard) } });
    const refusals = () => told.filter(({ problem }) => problem === 'over_limit').length;
    await punishments.punishByRule(found('mute', MANY[0]));
    await punishments.punishByRule(found('mute', MANY[1]));

    await punishments.punishByRule(found('mute', MANY[2]));
    await vi.waitFor(() => expect(refusals()).toBe(1));
    heard = true;
    await punishments.punishByRule(found('mute', MANY[3]));
    await vi.waitFor(() => expect(refusals()).toBe(2));
    await punishments.punishByRule(found('mute', MANY[4]));

    expect(refusals()).toBe(2);
  });

  it('is refused with the module off, with no end, and with a mirror that is not fresh', async () => {
    for (const durationSeconds of [0, 91 * 86_400, 1.5]) {
      expect(await rules().punishByRule(found('ban', MEMBER, { durationSeconds }))).toMatchObject({
        error: 'invalid_duration',
      });
    }
    await query('UPDATE empirebot.guild_module SET enabled = false');
    expect(await rules().punishByRule(found())).toEqual({ ok: false, error: 'module_off' });
    await query('UPDATE empirebot.guild_module SET enabled = true');
    await query(`UPDATE empirebot.guild_sync SET state = 'stale'`);
    expect(await rules().punishByRule(found())).toMatchObject({ error: 'not_allowed' });
    await query(`UPDATE empirebot.guild_sync SET state = 'fresh'`);

    expect([calls.filter((call) => call !== 'message'), await cases()]).toEqual([[], []]);
  });

  it('leaves a timeout that somebody gave in Discord itself, which a mute of its own would replace', async () => {
    members.set(MEMBER, new Date(now + 28 * 86_400_000));

    expect(await rules().punishByRule(found())).toEqual({ ok: false, error: 'already_muted' });
    expect([calls, await cases()]).toEqual([[], []]);

    // One that ended is in nobody's way.
    members.set(MEMBER, new Date(now - 1000));
    expect(await rules().punishByRule(found())).toMatchObject({ ok: true });
  });

  it('punishes once for a message delivered again, or found by two rules at once', async () => {
    const punishments = rules();
    const one = found();

    const both = await Promise.all([punishments.punishByRule(one), punishments.punishByRule(one)]);
    const again = await punishments.punishByRule({ ...one, rule: 'lab.bait' });
    const other = await punishments.punishByRule(found());

    expect(both.filter(({ ok }) => ok)).toHaveLength(1);
    expect(again).toMatchObject({ ok: true, number: 1 });
    expect(other).toMatchObject({ ok: false, error: 'already' });
    expect(calls.filter((call) => call === 'timeout')).toHaveLength(1);
  });

  it('never passes its limit with parallel events, or after a restart, and tells the refusal once', async () => {
    const punishments = rules();
    const outcomes = await Promise.all(MANY.slice(0, 5).map((userId) => punishments.punishByRule(found('mute', userId))));
    // A new process.
    const after = rules();
    await after.punishByRule(found('mute', MANY[5]));
    await after.punishByRule(found('mute', MANY[6]));

    expect(outcomes.filter(({ ok }) => ok)).toHaveLength(2);
    expect(await cases()).toHaveLength(2);
    expect(told.filter(({ problem }) => problem === 'over_limit')).toHaveLength(2);
    // Those of staff are apart.
    expect(await service().punish(request('mute', MANY[7]))).toMatchObject({ ok: true });
  });

  it('mutes instead once automatic bans reach the limit, past the window and a restart, until saved again', async () => {
    const before = rules();
    await before.punishByRule(found('ban', MANY[0]));
    await before.punishByRule(found('ban', MANY[1]));
    now += 24 * 3_600_000;
    await query(`UPDATE empirebot.guild_sync SET synced_at = now(), heartbeat_at = now() + interval '1 hour'`);

    const third = await rules().punishByRule(found('ban', MANY[2]));

    expect(third).toMatchObject({ ok: true, number: 3, kind: 'mute' });
    expect(await cases('kind, extract(epoch FROM ends_at - created_at)::int AS seconds')).toEqual([
      { kind: 'ban', seconds: 600 },
      { kind: 'ban', seconds: 600 },
      { kind: 'mute', seconds: STOPPED_BAN_MUTE_SECONDS },
    ]);
    // Told by the process that stopped them, and by the next one when a ban is first asked of it.
    expect(told.filter(({ problem }) => problem === 'bans_stopped')).toHaveLength(2);
  });

  it('counts automatic bans anew once somebody saves the ban again, also within the same window', async () => {
    const punishments = rules();
    await punishments.punishByRule(found('ban', MANY[0]));
    await punishments.punishByRule(found('ban', MANY[1]));

    // Only somebody who may ban says so.
    expect(await punishments.resumeRuleBans(staff(PLAIN))).toMatchObject({ ok: false, error: 'not_allowed' });
    expect(await punishments.punishByRule(found('ban', MANY[5]))).toMatchObject({ kind: 'mute' });
    expect(await punishments.resumeRuleBans(staff(MOD))).toEqual({ ok: true });
    expect(await punishmentsAudited()).toContainEqual({ actor_id: MOD, action: 'moderation.ban', outcome: 'success' });
    now += 60_000;

    for (const userId of [MANY[2], MANY[3]]) {
      expect(await punishments.punishByRule(found('ban', userId))).toMatchObject({ ok: true, kind: 'ban' });
    }
    expect(await punishments.punishByRule(found('ban', MANY[4]))).toMatchObject({ kind: 'mute' });
  });

  it('counts a ban whose reservation was waiting while the ban was saved', async () => {
    const punishments = rules();
    expect(await punishments.resumeRuleBans(staff(MOD))).toEqual({ ok: true });

    // `now` is from before that save, as of a ban that was queued on the lock.
    await punishments.punishByRule(found('ban', MANY[0]));
    await punishments.punishByRule(found('ban', MANY[1]));

    expect(await punishments.punishByRule(found('ban', MANY[2]))).toMatchObject({ ok: true, kind: 'mute' });
  });

  it('holds up neither a ban of its own nor that of a moderator while its mute is under way', async () => {
    const punishments = rules({ port: { ...port, setTimeout: hang } });
    void punishments.punishByRule(found('mute', MANY[0]));
    void punishments.punishByRule(found('mute', MANY[1]));
    await expect.poll(() => calls.filter((call) => call === 'hang')).toHaveLength(2);

    expect(await punishments.punishByRule(found('ban', MANY[0]))).toMatchObject({ ok: true, kind: 'ban' });
    expect(await punishments.punish(request('ban', MANY[1]))).toMatchObject({ ok: true, state: 'applied' });
  });

  it('does not ban when an unmute starts after the case was written', async () => {
    const punishments = rules();
    await punishments.punishByRule(found('mute'));
    let answer: () => void = () => undefined;
    say.beforeAnswer = () => new Promise<void>((resolve) => (answer = resolve));
    let unmuting: Promise<unknown> = Promise.resolve();
    say.message = async () => {
      unmuting = punishments.undo({ staff: staff(), kind: 'mute', targetId: MEMBER, reason: REASON });
      await expect.poll(() => calls).toContain('untimeout');
      return true;
    };
    calls = [];
    say.beforeAnswer = () => new Promise<void>((resolve) => (answer = resolve));

    const outcome = await punishments.punishByRule(found('ban'));
    answer();
    await unmuting;

    expect(outcome).toMatchObject({ ok: true, state: 'failed' });
    expect(calls).not.toContain('addBan');
  });

  it('saves the ban again only after a reservation under way, which cannot write the stop back', async () => {
    await rules().punishByRule(found('ban', MANY[0]));
    const reserving = await database.pool('empirebot_bot').connect();
    try {
      await reserving.query('BEGIN');
      await reserving.query('SELECT 1 FROM empirebot.moderation_counter WHERE guild_id = $1 FOR UPDATE', [HERE]);
      const resumed = rules().resumeRuleBans(staff(MOD));
      await expect
        .poll(async () => query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'`))
        .toHaveLength(1);
      await reserving.query(
        `INSERT INTO empirebot.automod_state (guild_id, bans_stopped_at) VALUES ($1, now())`,
        [HERE],
      );
      await reserving.query('COMMIT');
      await resumed;
    } finally {
      reserving.release();
    }

    expect(await query('SELECT bans_stopped_at, ban_saved_by::text AS by FROM empirebot.automod_state')).toEqual([
      { bans_stopped_at: null, by: MOD },
    ]);
  });

  it('still mutes when bans are stopped and the bot may no longer ban', async () => {
    await rules().punishByRule(found('ban', MANY[0]));
    await rules().punishByRule(found('ban', MANY[1]));
    const noBans = rules({ port: { ...port, mayAct: async (_, action) => action !== 'ban' } });

    expect(await noBans.punishByRule(found('ban', MANY[2]))).toMatchObject({ ok: true });
    expect((await cases('kind')).at(-1)).toEqual({ kind: 'mute' });
  });

  it('tells again that bans stopped when staff did not hear it', async () => {
    let heard = false;
    const punishments = rules({
      staff: { tell: async (_, notices) => (told.push(...notices), notices[0]?.problem !== 'bans_stopped' || heard) },
    });
    const stops = () => told.filter(({ problem }) => problem === 'bans_stopped').length;
    await punishments.punishByRule(found('ban', MANY[0]));
    await punishments.punishByRule(found('ban', MANY[1]));
    await vi.waitFor(() => expect(stops()).toBe(1));

    heard = true;
    await punishments.punishByRule(found('ban', MANY[2]));
    await vi.waitFor(() => expect(stops()).toBe(2));
    await punishments.punishByRule(found('ban', MANY[3]));

    expect(stops()).toBe(2);
  });

  it('does not ban for a queued message once staff lifted the mute, by hand or with the unmute under way', async () => {
    const punishments = rules({ limit: { punishments: 10, windowMinutes: 10, rules: 10 } });
    await punishments.punishByRule(found('mute', MANY[0]));
    await punishments.punishByRule(found('mute', MANY[1]));
    const queued = [found('ban', MANY[0]), found('ban', MANY[1])] as const;
    now += 1000;
    members.set(MANY[0] as string, null);
    let answer: () => void = () => undefined;
    say.beforeAnswer = () => new Promise<void>((resolve) => (answer = resolve));
    const unmuting = punishments.undo({ staff: staff(), kind: 'mute', targetId: String(MANY[1]), reason: REASON });
    await expect.poll(() => calls).toContain('untimeout');

    expect(await punishments.punishByRule(queued[0])).toEqual({ ok: false, error: 'lifted_since' });
    expect(await punishments.punishByRule(queued[1])).toMatchObject({ ok: false, error: 'in_progress' });
    answer();
    await unmuting;
    expect(await punishments.punishByRule(queued[1])).toEqual({ ok: false, error: 'lifted_since' });
    expect(bans.size).toBe(0);
  });

  it('counts as a lift neither a mute never confirmed nor an unmute that did not happen', async () => {
    const punishments = rules({ limit: { punishments: 10, windowMinutes: 10, rules: 10 } });
    const queued = found();
    say = { ...say, result: 'unknown', happens: false };
    await punishments.punishByRule(found());
    expect(await cases('closed_as')).toEqual([{ closed_as: 'not_found' }]);

    say = { ...say, result: 'done', happens: true };
    expect(await punishments.punishByRule(queued)).toMatchObject({ ok: true });
    say = { ...say, result: 'unknown', happens: false };
    await punishments.undo({ staff: staff(), kind: 'mute', targetId: MEMBER, reason: REASON });
    say = { ...say, result: 'done', happens: true };

    // Discord still shows the timeout: staff lifted nothing.
    expect(await punishments.punishByRule(found('ban'))).toMatchObject({ ok: true, kind: 'ban' });
  });

  it('does not say that somebody was punished when Discord did not confirm it', async () => {
    say.result = 'unknown';

    await rules().punishByRule(found('ban'));

    expect(told).toEqual([{ problem: 'unconfirmed', rule: 'lab.bait', number: 1, memberId: MEMBER }]);
  });

  it('does not punish again for a message from before staff lifted it, here or in Discord', async () => {
    const punishments = rules({ limit: { punishments: 10, windowMinutes: 10, rules: 10 } });
    const queued = found();
    await punishments.punishByRule(found());
    now += 1000;
    await punishments.undo({ staff: staff(), kind: 'mute', targetId: MEMBER, reason: REASON });

    expect(await punishments.punishByRule(queued)).toEqual({ ok: false, error: 'lifted_since' });
    // The clock of the lift is not Discord's: a few seconds after it still count as before.
    now += 3000;
    expect(await punishments.punishByRule(found())).toEqual({ ok: false, error: 'lifted_since' });
    now += 3000;
    expect(await punishments.punishByRule(found())).toMatchObject({ ok: true, number: 2 });

    // Lifted by hand, and not noticed yet: found now, so the queued one is refused all the same.
    const late = found();
    now += 6000;
    members.set(MEMBER, null);
    expect(await punishments.punishByRule(late)).toEqual({ ok: false, error: 'lifted_since' });
  });

  it('is recovered only by its own reason, and ended by the expiry, as the rule', async () => {
    const stopped = rules({ port: { ...port, addBan: hang } });
    void stopped.punishByRule(found('ban', MEMBER));
    void stopped.punishByRule(found('ban', MANY[0]));
    await expect.poll(() => calls.filter((call) => call === 'hang')).toHaveLength(2);
    bans.set(MEMBER, `#1 lab.bait ${REASON}`);
    bans.set(MANY[0] as string, 'banned by someone else');
    const numbers = await cases('number, target_id::text AS target');
    bans.set(MEMBER, `#${numbers.find(({ target }) => target === MEMBER)?.['number']} lab.bait ${REASON}`);
    members.delete(MEMBER);

    await rules().recover(0);

    expect(await query('SELECT state FROM empirebot.moderation_case ORDER BY target_id::text = $1 DESC', [MEMBER])).toEqual([
      { state: 'applied' },
      { state: 'unknown' },
    ]);
    // Staff had heard of neither: the process stopped before Discord answered.
    const punishments = told.map(({ problem }) => problem).filter((problem) => problem !== 'bans_stopped');
    expect(punishments.sort()).toEqual(['punished_ban', 'unconfirmed']);
    now += 601_000;
    await query(`UPDATE empirebot.guild_sync SET synced_at = now(), heartbeat_at = now() + interval '1 hour'`);
    await rules().expire(AbortSignal.timeout(5000));

    expect(bans.has(MEMBER)).toBe(false);
    expect(bans.has(MANY[0] as string)).toBe(true);
    const actors = (await punishmentsAudited()).map(({ actor_id }) => actor_id);
    expect(new Set(actors)).toEqual(new Set(['lab.bait']));
  });
});
