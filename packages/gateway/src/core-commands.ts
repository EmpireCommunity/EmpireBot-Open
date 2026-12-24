import {
  type BotPart,
  type CommandContext,
  type MemberPreferences,
  SUPPORTED_LOCALES,
} from '@empirecommunity/bot-contracts';
import {
  BLOCK_DURATIONS,
  type BlockService,
  type PreferenceService,
  type SuspensionService,
} from '@empirecommunity/bot-core';

import { dataHandlers, type DataScreenServices } from './core-data.js';
import { permissionHandlers, type PermissionScreenServices } from './core-permissions.js';
import { staffOf } from './core-screen.js';
import { settingsHandlers, type SettingsServices } from './core-settings.js';

/**
 * The handlers of /bot, the core's command (docs/contracts/module.md, "Core commands"). They only know the services
 * they are given; the app builds those.
 */

export interface CoreServices extends SettingsServices, PermissionScreenServices, DataScreenServices {
  readonly preferences: Pick<PreferenceService, 'save'>;
  readonly blocks: Pick<BlockService, 'block' | 'unblock'>;
  readonly suspensions: Pick<SuspensionService, 'lift'>;
}

/** What the router gives the core's handlers and no module's. */
export interface CoreContext {
  /** Reads the language and gender again, so that the reply that confirms a change already uses it. */
  refreshLocales(): Promise<void>;
  /** The largest file this member's upload may hold, in bytes. */
  readonly uploadLimit: number;
}

// The options only take the declared choices: "auto" and "none" remove the stored one.
function chosen({ options }: CommandContext): MemberPreferences {
  const { language, gender } = options;
  return {
    ...(language !== undefined && { locale: SUPPORTED_LOCALES.find((one) => one === language) ?? null }),
    ...(gender !== undefined && { gender: gender === 'female' || gender === 'male' ? gender : null }),
  };
}

// The choices of the option are the keys; absent is until staff unblock.
function expiry(duration: unknown): Date | null {
  const found = Object.entries(BLOCK_DURATIONS).find(([name]) => name === duration);
  const seconds = found?.[1] ?? null;
  return seconds === null ? null : new Date(Date.now() + seconds * 1000);
}

function blockHandlers(blocks: CoreServices['blocks']): NonNullable<BotPart['commands']> {
  return {
    'core.block': async (context) => {
      const { member, reason, duration } = context.options;
      const userId = String(member);
      const request = { guildId: context.guildId, userId, staff: staffOf(context) };
      const outcome = await blocks.block({ ...request, reason: String(reason), expiresAt: expiry(duration) });
      // The member is named by id and the reason is not repeated.
      await context.reply(
        outcome.ok ? { key: 'core.block.done', params: { member: userId } } : { key: outcome.reasonKey },
      );
    },
    'core.unblock': async (context) => {
      const userId = String(context.options['member']);
      const outcome = await blocks.unblock({ guildId: context.guildId, userId, staff: staffOf(context) });
      await context.reply(
        outcome.ok ? { key: 'core.unblock.done', params: { member: userId } } : { key: outcome.reasonKey },
      );
    },
  };
}

function suspensionHandlers(suspensions: CoreServices['suspensions']): NonNullable<BotPart['commands']> {
  return {
    'core.unsuspend': async (context) => {
      const userId = String(context.options['user']);
      const outcome = await suspensions.lift({ guildId: context.guildId, userId, staff: staffOf(context) });
      await context.reply(
        outcome.ok ? { key: 'core.unsuspend.done', params: { member: userId } } : { key: outcome.reasonKey },
      );
    },
  };
}

export function coreBotPart(services: CoreServices): BotPart {
  const { preferences } = services;
  const settings = settingsHandlers(services);
  const permissions = permissionHandlers(services);
  const data = dataHandlers(services);
  return {
    moduleId: 'core',
    components: { ...data.components, ...settings.components, ...permissions.components },
    commands: {
      ...data.commands,
      ...settings.commands,
      ...permissions.commands,
      ...blockHandlers(services.blocks),
      ...suspensionHandlers(services.suspensions),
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
