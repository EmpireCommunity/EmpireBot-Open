// What the role service asks of Discord, with a REST client that only records.
import { auditReason } from '@empirecommunity/bot-contracts';
import { DiscordAPIError, type REST } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

import { createRolePort } from './role-port.js';

const GUILD = '1300000000000000001';
const USER = '1300000000000000002';
const ROLE = '1300000000000000003';
const person = { guildId: GUILD, userId: USER };

const never = () => new Promise<never>(() => undefined);

function port(answer: () => Promise<unknown> = async () => undefined) {
  const rest = { get: vi.fn(answer), put: vi.fn(answer), delete: vi.fn(answer) };
  return { rest, roles: createRolePort(() => rest as unknown as REST) };
}
const options = (signal = new AbortController().signal) => ({ reason: 'on join', signal });

describe('the role port', () => {
  it.each([
    ['addRole', 'put'],
    ['removeRole', 'delete'],
  ] as const)('%s changes one role of one member, with the reason', async (name, method) => {
    const { rest, roles } = port();
    const given = options();

    expect(await roles[name](person, ROLE, given)).toBe('done');

    expect(rest[method]).toHaveBeenCalledExactlyOnceWith(`/guilds/${GUILD}/members/${USER}/roles/${ROLE}`, {
      reason: auditReason('on join'),
      signal: given.signal,
    });
  });

  it('gives up on a call that outlives its signal', async () => {
    const { roles } = port(never);
    const controller = new AbortController();
    const added = roles.addRole(person, ROLE, options(controller.signal));
    const read = roles.channels(GUILD, controller.signal);

    controller.abort(new Error('too long'));

    expect(await added).toBe('unknown');
    await expect(read).rejects.toThrow('too long');
  });

  it('reads when the timeout of a member ends, and none for who has none', async () => {
    const until = '2030-01-01T00:00:00.000Z';
    const signal = new AbortController().signal;

    const muted = port(async () => ({ roles: ['5'], communication_disabled_until: until }));
    expect(await muted.roles.member(person, signal)).toEqual({ roleIds: ['5'], timedOutUntil: until });
    const { rest, roles } = port(async () => ({}));
    expect(await roles.member(person, signal)).toEqual({ roleIds: [], timedOutUntil: null });
    expect(rest.get).toHaveBeenCalledWith(`/guilds/${GUILD}/members/${USER}`, expect.anything());
  });

  it('answers null for a member who is gone, and fails on another error', async () => {
    const signal = new AbortController().signal;
    const fails = (status: number, code: number) =>
      port(async () => Promise.reject(new DiscordAPIError({ message: 'x', code }, code, status, 'GET', 'url', {}))).roles;

    expect(await fails(404, 10007).member(person, signal)).toBeNull();
    await expect(fails(403, 50001).member(person, signal)).rejects.toThrow();
  });

  it('reads the overwrites of every channel', async () => {
    const { rest, roles } = port(async () => [
      { id: '2', permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: '1024' }] },
      { id: '3', permission_overwrites: [{ id: USER, type: 1, allow: '1024', deny: '0' }] },
      { id: '4' },
    ]);

    expect(await roles.channels(GUILD, new AbortController().signal)).toEqual([
      { channelId: '2', overwrites: [{ id: GUILD, type: 'role', allow: '0', deny: '1024' }] },
      { channelId: '3', overwrites: [{ id: USER, type: 'member', allow: '1024', deny: '0' }] },
      { channelId: '4', overwrites: [] },
    ]);
    expect(rest.get).toHaveBeenCalledWith(`/guilds/${GUILD}/channels`, expect.anything());
  });
});
