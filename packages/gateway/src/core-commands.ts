import {
  type BotPart,
  type CommandContext,
  type MemberPreferences,
  SUPPORTED_LOCALES,
} from '@empirecommunity/bot-contracts';
import type { PreferenceService } from '@empirecommunity/bot-core';

/**
 * The handlers of /bot, the core's command (docs/contracts/module.md, "Core commands"). They only know the services
 * they are given; the app builds those.
 */

export interface CoreServices {
  readonly preferences: Pick<PreferenceService, 'save'>;
}

/** What the router gives the core's handlers and no module's. */
export interface CoreContext {
  /** Reads the language and gender again, so that the reply that confirms a change already uses it. */
  refreshLocales(): Promise<void>;
}

// The options only take the declared choices: "auto" and "none" remove the stored one.
function chosen({ options }: CommandContext): MemberPreferences {
  const { language, gender } = options;
  return {
    ...(language !== undefined && { locale: SUPPORTED_LOCALES.find((one) => one === language) ?? null }),
    ...(gender !== undefined && { gender: gender === 'female' || gender === 'male' ? gender : null }),
  };
}

export function coreBotPart({ preferences }: CoreServices): BotPart {
  return {
    moduleId: 'core',
    commands: {
      'core.preferences': async (context) => {
        const changes = chosen(context);
        if (Object.keys(changes).length === 0) return context.reply({ key: 'core.preferences.nothing' });
        await preferences.save(context.guildId, context.actor.userId, changes);
        await (context as CommandContext & CoreContext).refreshLocales();
        await context.reply({ key: 'core.preferences.saved' });
      },
    },
  };
}
