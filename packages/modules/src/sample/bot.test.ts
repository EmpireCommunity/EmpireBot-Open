import type { CommandContext, ComponentContext } from '@empirecommunity/bot-contracts';
import { describe, expect, it, vi } from 'vitest';

import { sampleBotPart } from './bot.js';

const USER = '200000000000000001';

function context(extra: object) {
  const reply = vi.fn(async () => undefined);
  const update = vi.fn(async () => undefined);
  const actor = { kind: 'member', userId: USER };
  return { reply, update, given: { actor, options: {}, reply, update, ...extra } };
}

describe('sample module', () => {
  it('greets by the name given and puts who asked in the button', async () => {
    const test = context({ options: { name: 'Ana' } });

    await sampleBotPart.commands['sample.hello'](test.given as unknown as CommandContext);

    expect(test.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'sample.hello.greeting_named',
        params: { name: 'Ana' },
        buttons: [expect.objectContaining({ action: 'again', shortId: USER })],
      }),
    );
  });

  it('refuses a click by another member without changing the message', async () => {
    const test = context({ shortId: '200000000000000002' });

    await sampleBotPart.components.again(test.given as unknown as ComponentContext);

    expect(test.update).not.toHaveBeenCalled();
    expect(test.reply).toHaveBeenCalledWith({ key: 'sample.hello.not_yours' });
  });
});
