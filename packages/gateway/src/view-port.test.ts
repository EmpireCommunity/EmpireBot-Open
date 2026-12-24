// What the reader check asks of Discord, with a REST client that only records.
import type { REST } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

import { createViewPort } from './view-port.js';

const GUILD = '1300000000000000001';
const THREAD = '1300000000000000700';
const signal = () => new AbortController().signal;

const port = (answer: (route: string) => unknown) => {
  const get = vi.fn(async (route: string) => answer(route));
  return createViewPort(() => ({ get }) as unknown as REST);
};

describe('the view port', () => {
  it('reads the owner, the roles and the channels with their member and role overwrites', async () => {
    const found = await port((route) =>
      route.endsWith('/channels')
        ? [
            {
              id: '5',
              type: 2,
              parent_id: '6',
              permission_overwrites: [{ id: '7', type: 1, allow: '0', deny: '1024' }],
            },
            { id: '6', type: 4 },
          ]
        : { owner_id: '9', roles: [{ id: GUILD, permissions: '1024', name: '@everyone' }] },
    ).view(GUILD, signal());

    expect(found).toEqual({
      ownerId: '9',
      roles: [{ roleId: GUILD, permissions: '1024' }],
      channels: [
        { channelId: '5', type: 2, categoryId: '6', overwrites: [{ id: '7', type: 'member', allow: '0', deny: '1024' }] },
        { channelId: '6', type: 4, categoryId: null, overwrites: [] },
      ],
    });
  });

  const failing = (code: number) => () => {
    throw Object.assign(new Error('refused'), { code });
  };

  it.each<[string, (route: string) => unknown, boolean]>([
    ['is in the server', () => ({ guild_id: GUILD }), true],
    ['is of another server', () => ({ guild_id: '2' }), false],
    ['does not exist', failing(10003), false],
    ['is hidden from the bot', failing(50001), false],
  ])('says whether a thread that %s is there', async (_, answer, there) => {
    expect(await port(answer).threadExists(GUILD, THREAD, signal())).toBe(there);
  });

  it('does not take a failure of Discord for a thread that is gone', async () => {
    await expect(port(failing(0)).threadExists(GUILD, THREAD, signal())).rejects.toThrow('refused');
  });
});
