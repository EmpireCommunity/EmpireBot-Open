import type { BotPart, HandlerContext } from '@empirecommunity/bot-contracts';
import type { DataService } from '@empirecommunity/bot-core';

import type { CoreContext } from './core-commands.js';

/**
 * /bot data: a member's own data. Always about who asked: no option names anyone, and the button carries only the id of
 * a request that is read from the database for who clicked, where.
 */

export interface DataScreenServices {
  readonly data: Pick<DataService, 'export' | 'exportDelivered' | 'requestErase' | 'confirmErase'>;
}

const ownData = ({ guildId, actor }: HandlerContext) => ({ guildId, userId: actor.userId });

export function dataHandlers({ data }: DataScreenServices): Pick<BotPart, 'commands' | 'components'> {
  return {
    commands: {
      'core.data.export': async (context) => {
        const { uploadLimit } = context as typeof context & CoreContext;
        const outcome = await data.export(ownData(context), uploadLimit);
        if (!outcome.ok) {
          const minutes = Math.ceil(outcome.retryAfterSeconds / 60);
          return context.reply({ key: 'core.data.export.tooSoon', params: { minutes } });
        }
        let delivered = false;
        try {
          await context.reply({ key: 'core.data.export.ready', files: outcome.files });
          delivered = true;
        } finally {
          await data.exportDelivered(outcome.requestId, delivered);
        }
      },
      'core.data.delete': async (context) => {
        const shortId = await data.requestErase(ownData(context));
        await context.reply({
          key: 'core.data.delete.confirm',
          buttons: [{ action: 'data-confirm', shortId, labelKey: 'core.data.delete.button', style: 'danger' }],
        });
      },
    },
    components: {
      'data-confirm': async (context) => {
        // A refusal is a message of its own: the one with the button may not be of who clicked.
        const outcome = await data.confirmErase(ownData(context), context.shortId);
        if (outcome.status === 'confirmed') return context.update({ key: 'core.data.delete.started' });
        if (outcome.status === 'too_soon') {
          const minutes = Math.ceil(outcome.retryAfterSeconds / 60);
          return context.reply({ key: 'core.data.delete.tooSoon', params: { minutes } });
        }
        await context.reply({ key: `core.data.delete.${outcome.status}` });
      },
    },
  };
}
