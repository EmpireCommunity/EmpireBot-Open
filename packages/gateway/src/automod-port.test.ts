import { DiscordAPIError, type Guild, type REST } from 'discord.js';
import { describe, expect, it } from 'vitest';

import { createAutomodPort } from './automod-port.js';

const GUILD = '1300000000000000001';
const CHANNEL = '1300000000000000003';
const IDS = ['1300000000000000010', '1300000000000000011'];

const refusal = (code: number, status: number) =>
  new DiscordAPIError({ code, message: 'no' }, code, status, 'DELETE', 'url', { files: [], body: undefined });

function setUp(failure?: Error) {
  const sent: { route: string; body: unknown }[] = [];
  const request = async (route: string, { body }: { body?: unknown }) => {
    if (failure) throw failure;
    sent.push({ route, body });
  };
  const port = createAutomodPort(() => ({
    guild: {} as Guild,
    rest: { delete: request, post: request } as unknown as REST,
  }));
  const remove = (ids: readonly string[]) =>
    port.deleteMessages(GUILD, CHANNEL, ids, { reason: 'automod.flood', signal: new AbortController().signal });
  return { sent, remove };
}

describe('deleting for a rule', () => {
  it('deletes one message by itself and two or more in one bulk request', async () => {
    const { sent, remove } = setUp();

    await remove(IDS.slice(0, 1));
    await remove(IDS);

    expect(sent).toEqual([
      { route: `/channels/${CHANNEL}/messages/${IDS[0]}`, body: undefined },
      { route: `/channels/${CHANNEL}/messages/bulk-delete`, body: { messages: IDS } },
    ]);
  });

  it('counts a message gone already as deleted, and a 403 as refused', async () => {
    await expect(setUp(refusal(10_008, 404)).remove(IDS.slice(0, 1))).resolves.toBe('done');
    await expect(setUp(refusal(50_013, 403)).remove(IDS)).resolves.toBe('refused');
  });
});
