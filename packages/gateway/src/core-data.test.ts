import type { CommandContext, ReplySpec } from '@empirecommunity/bot-contracts';
import { describe, expect, it, vi } from 'vitest';

import { dataHandlers, type DataScreenServices } from './core-data.js';

const context = () => {
  const reply = vi.fn<(spec: ReplySpec) => Promise<void>>(async () => undefined);
  return { reply, context: { guildId: '1', actor: { kind: 'member', userId: '2' }, reply } as unknown as CommandContext };
};
const data = { requestErase: async () => 'r' } as unknown as DataScreenServices['data'];

describe('/bot data', () => {
  it.each<[string, DataScreenServices['policyAddress'], unknown]>([
    ['links the privacy policy of the server', async () => 'https://example.org/p', [
      { key: 'core.data.policy', params: { url: 'https://example.org/p' } },
    ]],
    ['says nothing of one that is not set', async () => null, undefined],
  ])('%s', async (_, policyAddress, lines) => {
    const test = context();
    const services = { data, ...(policyAddress && { policyAddress }) };

    await dataHandlers(services).commands?.['core.data.delete']?.(test.context);

    expect(test.reply.mock.calls[0]?.[0].lines).toEqual(lines);
  });
});
