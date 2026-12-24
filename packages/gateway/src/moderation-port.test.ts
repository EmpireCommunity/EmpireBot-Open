// What the moderation service asks of Discord, against the library's own REST client with a fake network.
import { auditReason } from '@empirecommunity/bot-contracts';
import { createTranslator } from '@empirecommunity/bot-i18n';
import { Collection, type Guild, PermissionFlagsBits, REST } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

import { createModerationPort, type GuildView, guildViewOf } from './moderation-port.js';

const GUILD = '1';
const OWNER = '2';
const USER = '3';
const { Administrator, BanMembers, KickMembers, ModerateMembers } = PermissionFlagsBits;
const role = (position: number, permissions = 0n) => ({ position, permissions });

const guild: GuildView = {
  name: 'Synthetic **server**',
  preferredLocale: 'en-US',
  ownerId: OWNER,
  roles: new Map([
    [GUILD, role(0)],
    ['low', role(1)],
    ['admin', role(2, Administrator)],
    ['bot', role(5, BanMembers | KickMembers | ModerateMembers)],
    ['top', role(9)],
  ]),
  botRoleIds: [GUILD, 'bot'],
};

const translator = createTranslator(
  new Map([['en', new Map([['moderation', { told: '{{server}}: case {{number}}, {{reason}}' }]])]]),
);

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const failure = (status: number, code: number) => Response.json({ code, message: 'synthetic' }, { status });
const done = () => new Response(null, { status: 204 });

function connected(answer: (sent: Sent) => Response = done, view: GuildView = guild) {
  const sent: Sent[] = [];
  let attempts = 0;
  const rest = new REST({
    retries: 0,
    offset: 0,
    hashSweepInterval: 0,
    handlerSweepInterval: 0,
    makeRequest: (async (url: string, init: RequestInit) => {
      attempts += 1;
      // As the real one does with an aborted signal: nothing leaves.
      if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const one = {
        method: String(init.method),
        path: new URL(url).pathname.replace('/api/v10', ''),
        query: new URL(url).search,
        headers: init.headers as Record<string, string>,
        body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      };
      sent.push(one);
      return answer(one);
    }) as never,
  }).setToken('synthetic-token');
  const port = createModerationPort({
    connection: () => ({ rest, guild: view }),
    translator,
    resolveLocale: async () => ({ member: 'en', guild: 'en', gender: null }),
  });
  return { port, sent, attempts: () => attempts };
}

const person = { guildId: GUILD, userId: USER };
const options = () => ({ reason: '#1 9 synthetic reason', signal: new AbortController().signal });

describe('the calls of a punishment', () => {
  const until = new Date('2026-01-02T03:04:05.000Z');
  type Port = ReturnType<typeof connected>['port'];

  it.each<[string, (port: Port) => Promise<unknown>, string, string, unknown]>([
    [
      'ban',
      (port) => port.addBan(person, { ...options(), deleteMessageSeconds: 3600 }),
      'PUT',
      `/guilds/${GUILD}/bans/${USER}`,
      { delete_message_seconds: 3600 },
    ],
    ['unban', (port) => port.removeBan(person, options()), 'DELETE', `/guilds/${GUILD}/bans/${USER}`, undefined],
    ['kick', (port) => port.kick(person, options()), 'DELETE', `/guilds/${GUILD}/members/${USER}`, undefined],
    [
      'timeout',
      (port) => port.setTimeout(person, until, options()),
      'PATCH',
      `/guilds/${GUILD}/members/${USER}`,
      { communication_disabled_until: until.toISOString() },
    ],
    [
      'end of a timeout',
      (port) => port.setTimeout(person, null, options()),
      'PATCH',
      `/guilds/${GUILD}/members/${USER}`,
      { communication_disabled_until: null },
    ],
  ])('send a %s with its audit log reason', async (_, call, method, path, body) => {
    const test = connected();

    expect(await call(test.port)).toBe('done');

    expect(test.sent).toMatchObject([{ method, path, body }]);
    expect(test.sent[0]?.headers['X-Audit-Log-Reason']).toBe(encodeURIComponent('#1 9 synthetic reason'));
  });

  it.each([
    [403, 50013, 'refused'],
    [400, 50035, 'refused'],
    [404, 10004, 'refused'],
    [404, 10007, 'not_found'],
    [404, 10026, 'not_found'],
    [500, 0, 'unknown'],
  ])('take %i with code %i as %s', async (status, code, result) => {
    const test = connected(() => failure(status, code));

    expect(await test.port.kick(person, options())).toBe(result);
  });

  it('are never sent once aborted, also while a rate limit holds them', async () => {
    let limited = true;
    const test = connected(() => {
      if (!limited) return done();
      limited = false;
      return Response.json({ retry_after: 0.05 }, { status: 429, headers: { 'retry-after': '0.05' } });
    });
    const abort = new AbortController();

    const result = test.port.kick(person, { reason: 'r', signal: abort.signal });
    await vi.waitFor(() => expect(test.sent).toHaveLength(1));
    abort.abort();

    expect(await result).toBe('unknown');
    // The library tries again after its wait, and finds the signal aborted.
    await vi.waitFor(() => expect(test.attempts()).toBe(2));
    expect(test.sent).toHaveLength(1);
  });
});

describe('the reads', () => {
  it('say a member is absent only when Discord says so', async () => {
    expect(await connected(() => failure(404, 10007)).port.member(person)).toBeNull();
    await expect(connected(() => failure(403, 50001)).port.member(person)).rejects.toThrow();
    await expect(connected(() => failure(404, 10004)).port.member(person)).rejects.toThrow();
  });

  it('give the end of a timeout and the reason of a ban', async () => {
    const test = connected((sent) =>
      Response.json(
        sent.path.includes('/bans/')
          ? { reason: '#1 9 why' }
          : { roles: [], communication_disabled_until: '2026-01-02T03:04:05.000000+00:00' },
      ),
    );

    expect(await test.port.member(person)).toEqual({ timeoutUntil: new Date('2026-01-02T03:04:05Z') });
    expect(await test.port.ban(person)).toEqual({ reason: '#1 9 why' });
    expect(await connected(() => failure(404, 10026)).port.ban(person)).toBeNull();
  });

  it.each<[string, 'ban' | 'kick' | 'mute', string[], string, boolean]>([
    ['a member below the bot', 'kick', ['low'], USER, true],
    ['a member at the bot’s height', 'kick', ['bot'], USER, false],
    ['a member above the bot', 'ban', ['top'], USER, false],
    ['the owner', 'ban', [], OWNER, false],
    ['the mute of an administrator', 'mute', ['admin'], USER, false],
    ['the kick of an administrator', 'kick', ['admin'], USER, true],
  ])('say whether the bot may act on %s', async (_, action, roles, userId, may) => {
    const test = connected(() => Response.json({ roles }));

    expect(await test.port.mayAct({ guildId: GUILD, userId }, action)).toBe(may);
  });

  it('say the bot may ban someone who is not there, and nothing without the permission', async () => {
    expect(await connected(() => failure(404, 10007)).port.mayAct(person, 'ban')).toBe(true);
    const bare = connected(done, { ...guild, botRoleIds: [GUILD] });

    expect(await bare.port.mayAct(person, 'ban')).toBe(false);
    expect(bare.sent).toEqual([]);
  });
});

describe('the direct message', () => {
  const message = { key: 'moderation.told', params: { number: 1, reason: '@everyone [x](https://a.invalid)' } };
  const signal = () => new AbortController().signal;

  it('names the server, mentions nobody and escapes what it repeats', async () => {
    const test = connected(() => Response.json({ id: '7' }));

    expect(await test.port.directMessage(person, message, signal())).toBe(true);

    expect(test.sent.map(({ path }) => path)).toEqual(['/users/@me/channels', '/channels/7/messages']);
    expect(test.sent[1]?.body).toEqual({
      content: 'Synthetic \\*\\*server\\*\\*: case 1, @everyone \\[x](https://a.invalid)',
      allowed_mentions: { parse: [] },
      flags: 4,
    });
  });

  it('is not sent when Discord refuses it', async () => {
    const test = connected(() => failure(403, 50007));

    expect(await test.port.directMessage(person, message, signal())).toBe(false);
  });
});

describe('what the bot knows of a server', () => {
  const roles = new Collection([['1', { id: '1', position: 0, permissions: { bitfield: 8n } }]]);
  const server = (me: unknown) =>
    ({ name: 'n', preferredLocale: 'en-US', ownerId: OWNER, roles: { cache: roles }, members: { me } }) as unknown as Guild;

  it('is read from the library’s server, and needs its own member', () => {
    expect(guildViewOf(server({ roles: { cache: roles } }))).toEqual({
      name: 'n',
      preferredLocale: 'en-US',
      ownerId: OWNER,
      roles: new Map([['1', { position: 0, permissions: 8n }]]),
      botRoleIds: ['1'],
    });
    expect(() => guildViewOf(server(null))).toThrow();
  });
});

describe('the audit log reason', () => {
  it.each(['a'.repeat(600), 'ç'.repeat(600), '😀'.repeat(600), `${'x'.repeat(500)}${'é😀'.repeat(20)}`])(
    'fits 512 characters once encoded, cut between characters',
    (text) => {
      const cut = auditReason(text);

      expect(encodeURIComponent(cut).length).toBeLessThanOrEqual(512);
      expect(encodeURIComponent(cut).length).toBeGreaterThan(500);
      expect(text.startsWith(cut)).toBe(true);
    },
  );

  it('takes a lone surrogate without failing', () => {
    expect(auditReason('a\uD800b')).toBe('a\uFFFDb');
  });
});

describe('what the end of a temporary ban asks', () => {
  it('asks for a page of 1000 bans above an id, and gives their ids', async () => {
    const test = connected(() => Response.json([{ reason: null, user: { id: '7' } }]));

    expect(await test.port.bans(GUILD, '6')).toEqual(['7']);
    expect(test.sent).toMatchObject([{ method: 'GET', path: `/guilds/${GUILD}/bans`, query: '?limit=1000&after=6' }]);
  });

  it('sends nothing for a read of a ban whose signal aborted', async () => {
    const test = connected();

    await expect(test.port.ban(person, AbortSignal.abort())).rejects.toThrow();
    expect(test.sent).toEqual([]);
  });

  it.each([
    ['with BanMembers', BanMembers, true],
    ['as administrator', Administrator, true],
    ['with neither', KickMembers, false],
  ])('says without a request whether it may unban, %s', async (_, permissions, expected) => {
    const view = { ...guild, roles: new Map([[GUILD, role(0)], ['bot', role(5, permissions)]]) };
    const test = connected(done, view);

    expect(await test.port.mayUnban(GUILD)).toBe(expected);
    expect(test.attempts()).toBe(0);
  });
});
