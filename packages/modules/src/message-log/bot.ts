import type { BotPart, ComponentContext, HandlerContext } from '@empirecommunity/bot-contracts';
import type { MessageLogService, SettingsChange } from '@empirecommunity/bot-domain';

import { messageLogManifest } from './index.js';
import { listMessage, settingsMessage, shownMessage } from './messages.js';

/** The commands of the message log and its record stage: each reads what was asked and leaves the rest to the service. */

const requestOf = ({ guildId, channelId, actor, interaction }: HandlerContext) => ({
  guildId,
  staff: { channelId, actor, interaction },
});

// The last id of what was given: an id as it is, or the end of a link to a message.
const messageIdOf = (given: string) => /([0-9]{17,19})\/?$/.exec(given.trim())?.[1];

export const messageLogBotPart = (service: MessageLogService) => {
  async function screen(context: HandlerContext, problem?: string) {
    const view = await service.settings(requestOf(context));
    return view.ok ? settingsMessage(view, problem) : { key: view.reasonKey };
  }

  // The revision is the one the screen read: a change made on an old screen is refused.
  async function change(context: ComponentContext, change: SettingsChange) {
    const revision = Number(context.shortId);
    const saved = await service.configure({ ...requestOf(context), revision, change });
    await context.update(await screen(context, saved.ok ? undefined : saved.reasonKey));
  }

  return {
    moduleId: messageLogManifest.id,
    commands: {
      'message-log.settings': async (context) => context.reply(await screen(context)),
      'message-log.show': async (context) => {
        const messageId = messageIdOf(String(context.options['message'] ?? ''));
        if (!messageId) return context.reply({ key: 'message-log.errors.not_found' });
        const outcome = await service.show({ ...requestOf(context), messageId });
        await context.reply(outcome.ok ? shownMessage(outcome.message) : { key: outcome.reasonKey });
      },
      'message-log.list': async (context) => {
        const { user, channel, page = 1 } = context.options;
        const outcome = await service.list({
          ...requestOf(context),
          userId: user === undefined ? undefined : String(user),
          channelId: channel === undefined ? undefined : String(channel),
          page: Number(page),
        });
        await context.reply(
          outcome.ok ? listMessage(outcome.total, outcome.messages, Number(page)) : { key: outcome.reasonKey },
        );
      },
    },
    components: {
      'notice-channel': (context) => change(context, { noticeChannelId: context.values[0] ?? null }),
      'ignored-channels': (context) => change(context, { ignoredChannelIds: context.values }),
      address: (context) => context.showModal({ action: 'address-form', shortId: context.shortId }),
    },
    modals: {
      'address-form': async (context) => {
        const saved = await service.configure({
          ...requestOf(context),
          revision: Number(context.shortId),
          change: { privacyPolicyUrl: (context.fields['url'] ?? '').trim() },
        });
        await context.reply(await screen(context, saved.ok ? undefined : saved.reasonKey));
      },
    },
    messages: {
      stage: 'record',
      record: (events) => service.record(events),
      dropped: (guildId, count) => service.dropped(guildId, count),
    },
  } satisfies BotPart;
};
