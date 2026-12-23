import type { BotPart, CommandHandler, ComponentHandler, Person } from '@empirecommunity/bot-contracts';

import { sampleManifest } from './index.js';

// The button carries who asked: anyone can click it, so the handler checks who did.
const againButton = (userId: string) =>
  [{ action: 'again', shortId: userId, labelKey: 'sample.hello.again' }] as const;

export interface SampleServices {
  /** Counts a use of the command for the member. */
  greeted(person: Person): Promise<void>;
}

const hello = (services: SampleServices): CommandHandler => async (context) => {
  await services.greeted({ guildId: context.guildId, userId: context.actor.userId });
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

export const sampleBotPart = (services: SampleServices) =>
  ({
    moduleId: sampleManifest.id,
    commands: { 'sample.hello': hello(services) },
    components: { again },
  }) as const satisfies BotPart;
