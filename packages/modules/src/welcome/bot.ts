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
} from "@empirecommunity/bot-contracts";
import type {
  Greeter,
  Greeting,
  WelcomeSetup,
  WelcomeView,
} from "@empirecommunity/bot-domain";

import { welcomeManifest } from "./index.js";

/** The settings screen and what happens when members come and go. */

/** How much of each text the screen shows: the two must fit in one message. */
const PREVIEW = 500;
/** Text and announcement channels. */
const POSTABLE = [0, 5];
const GREETINGS: readonly Greeting[] = ["welcome", "farewell"];

export interface WelcomeServices {
  readonly greeter: Greeter;
  readonly setup: WelcomeSetup;
}

type Staffed = CommandContext | ComponentContext | ModalContext;

const askingOf = ({ guildId, channelId, actor, interaction }: Staffed) => ({
  guildId,
  staff: { actor, interaction, ...(channelId !== null && { channelId }) },
});

function greetingLines(
  { settings }: WelcomeView,
  greeting: Greeting,
): MessageLine[] {
  const channel = settings[`${greeting}ChannelId`];
  const text = settings[`${greeting}Text`];
  return [
    channel === null
      ? { key: `welcome.settings.${greeting}.off` }
      : { key: `welcome.settings.${greeting}.channel`, params: { channel } },
    text === null
      ? { key: "welcome.settings.noText" }
      : {
          key: "welcome.settings.text",
          params: { text },
          max: { text: PREVIEW },
        },
  ];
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
      kind: "channel",
      channelTypes: POSTABLE,
      // A channel that was deleted or hidden cannot be shown as chosen.
      selected:
        channel !== null && view.channelIds.includes(channel) ? [channel] : [],
    };
  };
  return {
    key: "welcome.settings.screen",
    lines: [
      ...GREETINGS.flatMap((greeting) => greetingLines(view, greeting)),
      { key: "welcome.settings.help" },
    ],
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
      const outcome = await setup.save({
        ...asking,
        greeting,
        channelId,
        revision,
      });
      const view = await setup.view(asking);
      if (!view.ok) return context.reply({ key: view.reasonKey });
      await context.update(screenOf(view));
      if (!outcome.ok) await context.reply({ key: outcome.reasonKey });
    };
    components[`${greeting}-write`] = (context) =>
      context.showModal({
        action: `${greeting}-text`,
        shortId: context.shortId,
      });
    // Submitted empty, the text is taken away.
    modals[`${greeting}-text`] = async (context) => {
      const asking = askingOf(context);
      const written = (context.fields["text"] ?? "").trim();
      const outcome = await setup.save({
        ...asking,
        greeting,
        text: written === "" ? null : written,
      });
      if (!outcome.ok) return context.reply({ key: outcome.reasonKey });
      const view = await setup.view(asking);
      await context.reply(view.ok ? screenOf(view) : { key: view.reasonKey });
    };
  }

  return {
    moduleId: welcomeManifest.id,
    commands: {
      "welcome.settings": async (context) => {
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
