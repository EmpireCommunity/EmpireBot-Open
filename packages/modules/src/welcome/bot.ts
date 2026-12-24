import type {
  BotPart,
  CommandContext,
  ComponentContext,
  ComponentHandler,
  MessageLine,
  MessageSpec,
  ModalContext,
  ModalHandler,
  SelectSpec,
} from '@empirecommunity/bot-contracts';
import type { Greeter, Greeting, WelcomeSetup, WelcomeView } from '@empirecommunity/bot-domain';

import { welcomeManifest } from './index.js';

/** The settings screen and what happens when members come and go. */

/** What the two texts may take of the screen, whose own words need the rest of the 2000 characters of a message. */
const SCREEN_ROOM = 1500;
/** Text and announcement channels. */
const POSTABLE = [0, 5];
const GREETINGS: readonly Greeting[] = ['welcome', 'farewell'];

export interface WelcomeServices {
  readonly greeter: Greeter;
  readonly setup: WelcomeSetup;
}

type Staffed = CommandContext | ComponentContext | ModalContext;

const askingOf = ({ guildId, channelId, actor, interaction }: Staffed) => ({
  guildId,
  staff: { actor, interaction, ...(channelId !== null && { channelId }) },
});

// No less than what is shown of a text: each sign may get a backslash before it.
const shownLength = (text: string) => text.length + (text.match(/[^\p{L}\p{N}\s]/gu)?.length ?? 0);

// Each text whole or not at all, so that whoever picks a channel has seen what will be posted there.
function greetingLines({ settings }: WelcomeView): MessageLine[] {
  let room = SCREEN_ROOM;
  return GREETINGS.flatMap((greeting): MessageLine[] => {
    const channel = settings[`${greeting}ChannelId`];
    const text = settings[`${greeting}Text`];
    const where: MessageLine =
      channel === null
        ? { key: `welcome.settings.${greeting}.off` }
        : { key: `welcome.settings.${greeting}.channel`, params: { channel } };
    if (text === null) return [where, { key: 'welcome.settings.noText' }];
    if (shownLength(text) > room) return [where, { key: 'welcome.settings.longText', params: { length: text.length } }];
    room -= shownLength(text);
    return [where, { key: 'welcome.settings.text', params: { text } }];
  });
}

export function screenOf(view: WelcomeView): MessageSpec {
  const shortId = String(view.revision);
  const select = (greeting: Greeting): SelectSpec => {
    const channel = view.settings[`${greeting}ChannelId`];
    return {
      action: `${greeting}-channel`,
      shortId,
      placeholderKey: `welcome.settings.${greeting}.pick`,
      min: 0,
      kind: 'channel',
      channelTypes: POSTABLE,
      // A channel that was deleted or hidden cannot be shown as chosen.
      selected: channel !== null && view.channelIds.includes(channel) ? [channel] : [],
    };
  };
  return {
    key: 'welcome.settings.screen',
    lines: [...greetingLines(view), { key: 'welcome.settings.help' }],
    selects: GREETINGS.map(select),
    buttons: GREETINGS.map((greeting) => ({
      action: `${greeting}-write`,
      shortId,
      labelKey: `welcome.settings.${greeting}.write`,
    })),
  };
}

export function welcomeBotPart({ greeter, setup }: WelcomeServices) {
  const components: Record<string, ComponentHandler> = {};
  const modals: Record<string, ModalHandler> = {};

  for (const greeting of GREETINGS) {
    components[`${greeting}-channel`] = async (context) => {
      const asking = askingOf(context);
      const revision = Number(context.shortId);
      const [channelId = null] = context.values;
      const outcome = await setup.save({ ...asking, greeting, channelId, revision });
      const view = await setup.view(asking);
      if (!view.ok) return context.reply({ key: view.reasonKey });
      await context.update(screenOf(view));
      if (!outcome.ok) await context.reply({ key: outcome.reasonKey });
    };
    // The modal starts with the text of now, and carries the revision it was read at.
    components[`${greeting}-write`] = async (context) => {
      const current = await setup.read(askingOf(context));
      if (!current.ok) return context.reply({ key: current.reasonKey });
      const text = current.settings[`${greeting}Text`];
      if (text === null && current.settings[`${greeting}ChannelId`] === null) {
        return context.reply({ key: 'welcome.settings.errors.channelFirst' });
      }
      await context.showModal({
        action: `${greeting}-text`,
        shortId: String(current.revision),
        ...(text !== null && { values: { text } }),
      });
    };
    // Submitted empty, the text is taken away.
    modals[`${greeting}-text`] = async (context) => {
      const asking = askingOf(context);
      const written = (context.fields['text'] ?? '').trim();
      const revision = Number(context.shortId);
      const text = written === '' ? null : written;
      const outcome = await setup.save({ ...asking, greeting, text, revision });
      if (!outcome.ok) return context.reply({ key: outcome.reasonKey });
      const view = await setup.view(asking);
      await context.reply(view.ok ? screenOf(view) : { key: view.reasonKey });
    };
  }

  return {
    moduleId: welcomeManifest.id,
    commands: {
      'welcome.settings': async (context) => {
        const view = await setup.view(askingOf(context));
        await context.reply(view.ok ? screenOf(view) : { key: view.reasonKey });
      },
    },
    components,
    modals,
    members: {
      arrived: (guildId, arrivals) => greeter.arrived(guildId, arrivals),
      left: (guildId, departure) => greeter.left(guildId, departure),
      stop: () => greeter.stop(),
    },
  } satisfies BotPart;
}
