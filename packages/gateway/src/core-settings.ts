import { type BotPart, type HandlerContext, type Locale, SUPPORTED_LOCALES } from '@empirecommunity/bot-contracts';
import { ALERT_CHANNEL_TYPES, type AlertService, type ConfigurationService } from '@empirecommunity/bot-core';

import { PAGE_SIZE, pageButtons, pageNumber, pageOf, redraw, type Screen, staffOf } from './core-screen.js';
import type { CoreContext } from './core-commands.js';

/** The screens of /bot modules, language and alerts. */

export interface SettingsServices {
  readonly configuration: Pick<ConfigurationService, 'listModules' | 'setModuleEnabled' | 'setServerLocale'>;
  readonly alerts: Pick<AlertService, 'channel' | 'setChannel'>;
}

async function modulesScreen({ configuration }: SettingsServices, context: HandlerContext, page = 0): Promise<Screen> {
  const listed = await configuration.listModules({ guildId: context.guildId, staff: staffOf(context) });
  if (!listed.ok) return listed;
  const { modules } = listed;
  if (modules.length === 0) return { ok: true, screen: { key: 'core.modules.none' } };
  const named = (enabled: boolean) =>
    modules
      .filter((module) => module.enabled === enabled)
      .map(({ moduleId }) => moduleId)
      .join(', ') || '-';
  // A page of an old screen can be past the end, and a menu with no option is refused by Discord.
  const shown = Math.min(page, Math.ceil(modules.length / PAGE_SIZE) - 1);
  // Each choice says what it does, so that one made on an old screen never switches the wrong way.
  const options = pageOf(modules, shown).map(({ moduleId, enabled }) => ({
    value: `${enabled ? 'off' : 'on'}:${moduleId}`,
    labelKey: enabled ? 'core.modules.turnOff' : 'core.modules.turnOn',
    params: { module: moduleId },
  }));
  const select = { action: 'module-pick', shortId: String(shown), placeholderKey: 'core.modules.pick' } as const;
  return {
    ok: true,
    screen: {
      key: 'core.modules.screen',
      params: { on: named(true), off: named(false) },
      selects: [{ ...select, kind: 'string', options }],
      buttons: pageButtons('module-page', modules.length, shown),
    },
  };
}

function languageScreen(current: string): Screen {
  return {
    ok: true,
    screen: {
      key: `core.language.current.${current}`,
      buttons: SUPPORTED_LOCALES.map((locale) => ({
        action: 'language-set',
        shortId: locale,
        labelKey: `core.language.choose.${locale}`,
        style: locale === current ? 'primary' : 'secondary',
      })),
    },
  };
}

async function alertsScreen({ alerts }: SettingsServices, context: HandlerContext): Promise<Screen> {
  const current = await alerts.channel({ guildId: context.guildId, staff: staffOf(context) });
  if (!current.ok) return current;
  const { channelId } = current;
  return {
    ok: true,
    screen: {
      key: channelId === null ? 'core.alerts.screenNone' : 'core.alerts.screen',
      selects: [
        {
          kind: 'channel',
          action: 'alerts-channel',
          shortId: 'set',
          placeholderKey: 'core.alerts.pick',
          channelTypes: ALERT_CHANNEL_TYPES,
          selected: channelId === null ? [] : [channelId],
        },
      ],
      buttons: channelId === null ? [] : [{ action: 'alerts-off', shortId: 'off', labelKey: 'core.alerts.off' }],
    },
  };
}

function moduleHandlers(services: SettingsServices): Pick<BotPart, 'commands' | 'components'> {
  return {
    commands: {
      'core.modules': async (context) => {
        const screen = await modulesScreen(services, context);
        await context.reply(screen.ok ? screen.screen : { key: screen.reasonKey });
      },
    },
    components: {
      'module-page': async (context) =>
        redraw(context, await modulesScreen(services, context, pageNumber(context.shortId))),
      'module-pick': async (context) => {
        const [, state, moduleId] = /^(on|off):(.+)$/.exec(context.values[0] ?? '') ?? [];
        if (!moduleId) return context.reply({ key: 'errors.invalid_input' });
        const { guildId } = context;
        const staff = staffOf(context);
        const enabled = state === 'on';
        const outcome = await services.configuration.setModuleEnabled({ guildId, moduleId, enabled, staff });
        const screen = await modulesScreen(services, context, pageNumber(context.shortId));
        await redraw(context, screen, outcome.ok ? null : outcome.reasonKey);
      },
    },
  };
}

function languageHandlers({ configuration }: SettingsServices): Pick<BotPart, 'commands' | 'components'> {
  return {
    commands: {
      'core.language': async (context) => {
        const screen = languageScreen(context.locales.guild);
        if (screen.ok) await context.reply(screen.screen);
      },
    },
    components: {
      'language-set': async (context) => {
        const locale: Locale | undefined = SUPPORTED_LOCALES.find((one) => one === context.shortId);
        if (!locale) return context.reply({ key: 'errors.invalid_input' });
        const { guildId } = context;
        const outcome = await configuration.setServerLocale({ guildId, locale, staff: staffOf(context) });
        if (!outcome.ok) return context.reply({ key: outcome.reasonKey });
        await (context as typeof context & CoreContext).refreshLocales();
        await redraw(context, languageScreen(locale));
      },
    },
  };
}

function alertHandlers(services: SettingsServices): Pick<BotPart, 'commands' | 'components'> {
  const choose = async (context: Parameters<NonNullable<BotPart['components']>[string]>[0], channelId: string | null) => {
    const { guildId } = context;
    const outcome = await services.alerts.setChannel({ guildId, channelId, staff: staffOf(context) });
    const undelivered = `core.alerts.${channelId === null ? 'ownerUnreachable' : 'notDelivered'}`;
    const refusal = outcome.ok ? (outcome.delivered ? null : undelivered) : outcome.reasonKey;
    await redraw(context, await alertsScreen(services, context), refusal);
  };
  return {
    commands: {
      'core.alerts': async (context) => {
        const screen = await alertsScreen(services, context);
        await context.reply(screen.ok ? screen.screen : { key: screen.reasonKey });
      },
    },
    components: {
      'alerts-channel': async (context) => {
        const [channelId] = context.values;
        if (!channelId) return context.reply({ key: 'errors.invalid_input' });
        await choose(context, channelId);
      },
      'alerts-off': (context) => choose(context, null),
    },
  };
}

export function settingsHandlers(services: SettingsServices): Pick<BotPart, 'commands' | 'components'> {
  const parts = [moduleHandlers(services), languageHandlers(services), alertHandlers(services)];
  return {
    commands: Object.assign({}, ...parts.map((part) => part.commands)) as NonNullable<BotPart['commands']>,
    components: Object.assign({}, ...parts.map((part) => part.components)) as NonNullable<BotPart['components']>,
  };
}
