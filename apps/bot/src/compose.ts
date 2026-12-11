import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import {
  type Authorizer,
  createBlockService,
  createConfigurationService,
  createCooldownService,
  createPreferenceService,
  type Logger,
} from '@empirecommunity/bot-core';
import type { Pool } from '@empirecommunity/bot-db';
import type { CoreServices, GatewayPorts } from '@empirecommunity/bot-gateway';

/** What the gateway asks of the rest of the bot, built from the services of bot-core. */
export function composeBot(options: {
  readonly pool: Pool;
  readonly authorizer: Pick<Authorizer, 'authorize'>;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly logger: Logger;
}): { readonly ports: GatewayPorts; readonly services: CoreServices } {
  const { pool, manifests, logger } = options;
  const { authorize } = options.authorizer;
  const blocks = createBlockService({ pool, authorize });
  const configuration = createConfigurationService({ pool, authorize, manifests, logger });
  const cooldowns = createCooldownService({ pool });
  const preferences = createPreferenceService({ pool, logger });
  return {
    ports: {
      authorize,
      isBlocked: blocks.isBlocked,
      isModuleEnabled: configuration.isModuleEnabled,
      checkCooldown: cooldowns.check,
      resolveLocale: preferences.resolveLocale,
    },
    services: { preferences },
  };
}
