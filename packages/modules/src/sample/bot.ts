import type { BotPart, CommandHandler, ComponentHandler } from '@empirecommunity/bot-contracts';

import { sampleManifest } from './index.js';

// The button carries who asked: anyone can click it, so the handler checks who did.
const againButton = (userId: string) =>
  [{ action: 'again', shortId: userId, labelKey: 'sample.hello.again' }] as const;

const hello: CommandHandler = async (context) => {
  const name = context.options['name'];
  const buttons = againButton(context.actor.userId);
  await context.reply(
    typeof name === 'string'
      ? { key: 'sample.hello.greeting_named', params: { name }, buttons }
      : { key: 'sample.hello.greeting', buttons },
  );
};

const again: ComponentHandler = async (context) => {
  if (context.shortId !== context.actor.userId) {
    await context.reply({ key: 'sample.hello.not_yours' });
    return;
  }
  await context.update({ key: 'sample.hello.greeting', buttons: againButton(context.actor.userId) });
};

export const sampleBotPart = {
  moduleId: sampleManifest.id,
  commands: { 'sample.hello': hello },
  components: { again },
} as const satisfies BotPart;
