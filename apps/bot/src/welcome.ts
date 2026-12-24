import type {
  ConfigurationService,
  AlertService,
  Logger,
} from "@empirecommunity/bot-core";
import { loadServerSummary, type Pool } from "@empirecommunity/bot-db";
import { createGreeter, createWelcomeSetup } from "@empirecommunity/bot-domain";
import {
  type BotApp,
  escapeText,
  type GatewayPorts,
} from "@empirecommunity/bot-gateway";
import type { WelcomeServices } from "@empirecommunity/bot-modules/welcome/bot";

/** What the welcome module asks for, built over an application that is created after it. */
export function composeWelcome(options: {
  readonly pool: Pool;
  readonly configuration: ConfigurationService;
  readonly isBlocked: GatewayPorts["isBlocked"];
  readonly alerts: Pick<AlertService, "tell">;
  readonly logger: Logger;
  /** Undefined until the application exists; every call to Discord fails then. */
  readonly app: () => BotApp | undefined;
}): WelcomeServices {
  const { pool, configuration, isBlocked, alerts, logger } = options;
  const app = () => {
    const found = options.app();
    if (!found) throw new Error("the bot has not started");
    return found;
  };
  return {
    greeter: createGreeter({
      configuration,
      isBlocked,
      alerts,
      logger,
      escape: escapeText,
      server: (guildId) => loadServerSummary(pool, guildId),
      post: async (guildId, channelId, compose, userIds, signal) =>
        app().postText(guildId, channelId, compose, userIds, signal),
    }),
    setup: createWelcomeSetup({
      pool,
      configuration,
      channels: async (guildId, signal) =>
        app().roles.channels(guildId, signal),
      botUserId: () => options.app()?.botUserId(),
    }),
  };
}
