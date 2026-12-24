import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import type { AlertService, Authorizer, ConfigurationService, Logger, Outcome } from '@empirecommunity/bot-core';
import { insertRuleDeletion, loadAlertDestination, type Pool } from '@empirecommunity/bot-db';
import {
  AUTOMOD_DEFAULTS,
  type AutomodSettings,
  baitProblem,
  createAutomodSetup,
  createAutomodStage,
  type ModerationService,
} from '@empirecommunity/bot-domain';
import type { AutomodPort, BotApp } from '@empirecommunity/bot-gateway';
import type { Translator } from '@empirecommunity/bot-i18n';
import type { AutomodServices } from '@empirecommunity/bot-modules/automod/bot';
import { ruleNotice } from '@empirecommunity/bot-modules/moderation/bot';

/** The settings are read at most this long after they changed (docs/contracts/messages.md, "Settings"). */
const SETTINGS_MS = 30_000;

/** What the automod module asks for, built over an application that is created after it. */
export function composeAutomod(options: {
  readonly pool: Pool;
  readonly authorizer: Pick<Authorizer, 'authorize' | 'isStaff'>;
  readonly configuration: ConfigurationService;
  readonly moderation: ModerationService;
  readonly alerts: Pick<AlertService, 'staffNotices'>;
  readonly translator: Translator;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly messageContent: boolean;
  readonly windowMinutes: number;
  readonly logger: Logger;
  /** Undefined until the application exists; every call to Discord fails then. */
  readonly app: () => BotApp | undefined;
}): AutomodServices & { stop(): void } {
  const { pool, authorizer, configuration, moderation, manifests, messageContent, logger } = options;
  const app = () => {
    const found = options.app();
    if (!found) throw new Error('the bot has not started');
    return found;
  };
  const port: AutomodPort = {
    deleteMessages: async (...call) => app().automod.deleteMessages(...call),
    channelFacts: async (guildId, channelId) => app().automod.channelFacts(guildId, channelId),
    missingPermissions: (guildId) => app().automod.missingPermissions(guildId),
  };

  // The read itself is held, so that a flood after it expired asks the database once.
  const cache = new Map<string, { readonly at: number; readonly value: Promise<AutomodSettings> }>();
  const read = async (guildId: string) => {
    const stored = await configuration.readSettings({ guildId, moduleId: 'automod' });
    return { ...AUTOMOD_DEFAULTS, ...(stored.value as Partial<AutomodSettings>) };
  };
  const settings = (guildId: string) => {
    const held = cache.get(guildId);
    if (held && performance.now() - held.at < SETTINGS_MS) return held.value;
    const value = read(guildId);
    cache.set(guildId, { at: performance.now(), value });
    value.catch(() => {
      if (cache.get(guildId)?.value === value) cache.delete(guildId);
    });
    return value;
  };

  const stage = createAutomodStage({
    settings,
    isStaff: (guildId, userId, held) => authorizer.isStaff(guildId, userId, held),
    punishByRule: (request) => moderation.punishByRule(request),
    deleteMessages: port.deleteMessages,
    async baitQualifies(guildId, channelId, { exemptChannelIds }) {
      const facts = await port.channelFacts(guildId, channelId);
      if (!facts || (facts.categoryId !== null && exemptChannelIds.includes(facts.categoryId))) return false;
      const alerts = await loadAlertDestination(pool, guildId);
      const context = { alertChannelId: alerts?.channelId ?? null, exemptChannelIds };
      return baitProblem(channelId, facts, context) === null;
    },
    staff: options.alerts.staffNotices,
    reason: async (guildId, rule) =>
      options.translator.translate(await app().serverLocale(guildId), `automod.reason.${rule}`),
    notice: ruleNotice,
    audit: (guildId, rule, userId) => insertRuleDeletion(pool, guildId, rule, userId),
    logger,
    windowMinutes: options.windowMinutes,
  });

  const setup = createAutomodSetup({
    pool,
    configuration,
    authorize: authorizer.authorize,
    resumeRuleBans: (staff) => moderation.resumeRuleBans(staff),
    channels: async (guildId, signal) => app().roles.channels(guildId, signal),
    channelFacts: port.channelFacts,
    missingPermissions: port.missingPermissions,
    botUserId: () => options.app()?.botUserId(),
    sensitive: manifests.flatMap(({ capabilities = [] }) =>
      capabilities.filter(({ sensitive }) => sensitive).map(({ key }) => key),
    ),
    messageContent,
  });
  // What was just saved is read at once, not half a minute later.
  const save: typeof setup.save = async (request): Promise<Outcome> => {
    const outcome = await setup.save(request);
    cache.delete(request.guildId);
    return outcome;
  };

  return {
    setup: { ...setup, save },
    messages: { stage: 'guard', check: stage.check },
    stop: stage.stop,
  };
}
