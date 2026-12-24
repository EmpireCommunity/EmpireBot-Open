import type { MemberArrival, MirrorStore } from '@empirecommunity/bot-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { REQUEST_GAP_MS } from './member-sync.js';
import { createMirror, type Mirror } from './mirror.js';
import { present, recordingLogger } from './testkit/discord.testkit.js';

// The order and the failure paths of the writes, with a store that only records them. What reaches the rows is proven
// against PostgreSQL in tools/mirror/.
const GUILD = '100000000000000001';
const OTHER = '100000000000000002';
const guild = (id: string) => ({
  id,
  name: 'server',
  owner_id: '7',
  roles: [{ id, name: '@everyone', position: 0, permissions: '0', managed: false }],
  channels: [{ id: '61', type: 4 }],
});

const METHODS = [
  'markAllStale',
  'saveGuild',
  'updateGuild',
  'saveRole',
  'deleteRole',
  'saveChannel',
  'deleteChannel',
  'saveMember',
  'removeMember',
  'saveMemberList',
  'markStale',
  'markLeft',
  'markLeftExcept',
  'heartbeat',
] as const;

const open: Mirror[] = [];
const abort = new AbortController();
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((mirror) => mirror.stop()));
});

function start(arrived?: (guildId: string, arrivals: readonly MemberArrival[]) => void) {
  const calls: string[] = [];
  const failures = new Map<string, number>();
  const store = Object.fromEntries(
    METHODS.map((method) => [
      method,
      vi.fn(async (first?: unknown) => {
        const left = failures.get(method) ?? 0;
        failures.set(method, left - 1);
        if (left > 0) throw Object.assign(new Error(), { code: '57P01' });
        calls.push(typeof first === 'string' ? `${method} ${first}` : method);
        // A removal answers with the commands it left with nothing: none here. One member written is no arrival.
        return method === 'saveMember' || method === 'removeMember' ? null : [];
      }),
    ]),
  ) as unknown as MirrorStore;
  const requestMembers = vi.fn<(shardId: number, guildId: string, nonce: string) => void>();
  const { logger, entries } = recordingLogger();
  const mirror = createMirror({ store, logger, signal: abort.signal, isAllowedGuild: () => true, requestMembers, lost: () => undefined, ...(arrived && { arrived }) });
  open.push(mirror);
  const send = async (type: string, data: unknown, shardId = 0) => {
    mirror.dispatch(type, data, shardId);
    await mirror.idle();
  };
  const fail = (method: (typeof METHODS)[number], times = 1) => void failures.set(method, times);
  const events = () => entries.map(({ event }) => event);
  return { mirror, store, send, calls, fail, requestMembers, events };
}

describe('role mirror', () => {
  it('gives no heartbeat until the mark of a new session is written', async () => {
    vi.useFakeTimers();
    const test = start();
    await test.send('GUILD_CREATE', guild(GUILD));
    test.fail('markAllStale', 2);

    test.mirror.dispatch('READY', { guilds: [{ id: GUILD }] }, 0);
    // Discord sends the server again while the mark is still being retried.
    test.mirror.dispatch('GUILD_CREATE', guild(GUILD), 0);
    await test.mirror.heartbeat();
    expect(test.calls).not.toContain('heartbeat');

    await vi.advanceTimersByTimeAsync(3000);
    await test.mirror.idle();
    await test.mirror.heartbeat();

    expect(test.calls.slice(1)).toEqual(['markAllStale', 'markLeftExcept', 'saveGuild', 'heartbeat']);
  });

  it('marks what waited for the member list as found in it: it may tell of long ago', async () => {
    vi.useFakeTimers();
    const arrived = vi.fn();
    const test = start(arrived);
    const screened = { userId: '8', joinedAt: null, kind: 'screened', pending: false, bot: false } as const;
    vi.mocked(test.store.saveMember).mockResolvedValueOnce(screened);

    await test.send('GUILD_CREATE', guild(GUILD));
    await test.send('GUILD_MEMBER_UPDATE', { guild_id: GUILD, user: { id: '8' }, roles: [], pending: false });
    expect(arrived).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REQUEST_GAP_MS);
    const nonce = test.requestMembers.mock.calls[0]?.[2];
    await test.send('GUILD_MEMBERS_CHUNK', { guild_id: GUILD, members: [], chunk_index: 0, chunk_count: 1, nonce });

    expect(arrived).toHaveBeenCalledWith(GUILD, [{ ...screened, listed: true }]);
  });

  it('retries a departure of a new session until it is written', async () => {
    vi.useFakeTimers();
    const test = start();
    test.fail('markLeftExcept');

    test.mirror.dispatch('READY', { guilds: [] }, 0);
    await vi.advanceTimersByTimeAsync(1000);
    await test.mirror.idle();

    expect(test.calls).toEqual(['markAllStale', 'markLeftExcept']);
    expect(test.events()).toContain('mirror.mark_left_failed');
  });

  it('marks no departure from a READY it cannot read', async () => {
    const test = start();

    await test.send('READY', {});

    expect(test.calls).toEqual(['markAllStale']);
    expect(test.events()).toContain('mirror.invalid_event');
  });

  it('synchronizes again the servers of the other shards after a new session', async () => {
    vi.useFakeTimers();
    const test = start();
    await test.send('GUILD_CREATE', guild(GUILD), 0);
    await test.send('GUILD_CREATE', guild(OTHER), 1);
    test.calls.length = 0;

    await test.send('READY', { guilds: [{ id: GUILD }], shard: [0, 2] }, 0);

    expect(test.calls).toEqual(['markAllStale', 'markLeftExcept', 'saveGuild']);
    await vi.advanceTimersByTimeAsync(REQUEST_GAP_MS);
    expect(present(test.requestMembers.mock.lastCall).slice(0, 2)).toEqual([1, OTHER]);
  });

  // Sensitive actions trust a fresh mirror: rows that missed a change must not become one.
  it('never calls fresh a server with a failed write: no member list over it and no heartbeat', async () => {
    const test = start();
    await test.send('GUILD_CREATE', guild(GUILD));
    await test.send('GUILD_CREATE', guild(OTHER));
    const [, , nonce] = present(test.requestMembers.mock.calls[0]);
    test.fail('saveRole');
    const role = { id: '62', name: 'r', position: 1, permissions: '0', managed: false };

    await test.send('GUILD_ROLE_CREATE', { guild_id: GUILD, role });
    const members = [{ user: { id: '7' }, roles: [] }];
    await test.send('GUILD_MEMBERS_CHUNK', { guild_id: GUILD, members, chunk_index: 0, chunk_count: 1, nonce });
    await test.mirror.heartbeat();

    expect(test.store.saveMemberList).not.toHaveBeenCalled();
    expect(test.store.heartbeat).toHaveBeenCalledExactlyOnceWith([OTHER]);
  });

  it('retries a departure that failed, at the next heartbeat', async () => {
    const test = start();
    await test.send('GUILD_CREATE', guild(GUILD));
    test.fail('markLeft');
    await test.send('GUILD_DELETE', { id: GUILD });

    await test.mirror.heartbeat();
    await test.mirror.idle();

    expect(test.calls).toEqual(['saveGuild', `markStale ${GUILD}`, `markLeft ${GUILD}`]);
  });

  it('writes the changes of a server it holds, and nothing of one it does not', async () => {
    const test = start();
    await test.send('GUILD_CREATE', guild(GUILD));
    const channel = { id: '61', guild_id: GUILD, type: 0, name: 'general' };

    await test.send('GUILD_UPDATE', { id: GUILD, name: 'renamed', owner_id: '8' });
    await test.send('CHANNEL_UPDATE', channel);
    await test.send('GUILD_UPDATE', { id: OTHER, name: 'renamed', owner_id: '8' });
    await test.send('CHANNEL_UPDATE', { ...channel, guild_id: OTHER });
    await test.send('GUILD_DELETE', { id: OTHER, unavailable: true });
    await test.send('TYPING_START', {});

    expect(test.calls).toEqual(['saveGuild', `updateGuild ${GUILD}`, `saveChannel ${GUILD}`]);
  });

  it('passes the limit Discord reports on to the member request, and ignores other opcodes', async () => {
    const test = start();
    await test.send('GUILD_CREATE', guild(GUILD));
    const nonce = present(test.requestMembers.mock.lastCall)[2];
    const limited = { retry_after: 60, meta: { guild_id: GUILD, nonce } };

    await test.send('RATE_LIMITED', { ...limited, opcode: 3 });
    expect(test.events()).not.toContain('mirror.sync_failed');

    await test.send('RATE_LIMITED', { ...limited, opcode: 8 });
    expect(test.events()).toContain('mirror.sync_failed');
  });

  it('only logs a failed heartbeat and an unreadable payload of an unknown server', async () => {
    const test = start();
    await test.send('GUILD_CREATE', guild(GUILD));
    test.fail('heartbeat');

    await test.mirror.heartbeat();
    await test.send('GUILD_DELETE', null);

    expect(test.events()).toEqual(['mirror.heartbeat_failed', 'mirror.invalid_event']);
  });

  it('writes nothing after a stop', async () => {
    const test = start();
    await test.mirror.stop();

    await test.send('GUILD_CREATE', guild(GUILD));
    await test.mirror.heartbeat();

    expect(test.calls).toEqual([]);
  });
});
