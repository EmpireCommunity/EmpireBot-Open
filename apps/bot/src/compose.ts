import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import {
  type AlertSender,
  type AlertService,
  type AlertVolume,
  type Authorizer,
  type ConfigurationService,
  createAlertService,
  createBlockService,
  createConfigurationService,
  createCooldownService,
  createDataService,
  createPermissionService,
  createPreferenceService,
  createSuspensionService,
  type DataService,
  type DataServiceOptions,
  type Logger,
} from '@empirecommunity/bot-core';
import type { Pool } from '@empirecommunity/bot-db';
import type { CoreServices, GatewayPorts } from '@empirecommunity/bot-gateway';

/** What the gateway asks of the rest of the bot, built from the services of bot-core. */
export function composeBot(options: {
  readonly pool: Pool;
  readonly authorizer: Pick<Authorizer, 'authorize' | 'recordDenied'>;
  /** How alerts are posted, and how many before a summary. */
  readonly alerts: AlertVolume & { readonly sender: AlertSender; readonly now?: () => number };
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  /** What "my data" needs beyond the database. */
  readonly memberData: Pick<DataServiceOptions, 'pseudonymKey' | 'tombstoneDays' | 'enqueueErase' | 'now'>;
  readonly logger: Logger;
}): {
  readonly ports: GatewayPorts;
  readonly services: CoreServices;
  readonly alerts: AlertService;
  readonly data: DataService;
  readonly configuration: ConfigurationService;
} {
  const { pool, manifests, logger } = options;
  const { authorize } = options.authorizer;
  const blocks = createBlockService({ pool, authorize });
  const suspensions = createSuspensionService({ pool, authorizer: options.authorizer });
  const configuration = createConfigurationService({ pool, authorize, manifests, logger });
  const cooldowns = createCooldownService({ pool });
  const preferences = createPreferenceService({ pool, logger });
  const permissions = createPermissionService({ pool, authorizer: options.authorizer, manifests });
  const alerts = createAlertService({ pool, authorize, manifests, logger, ...options.alerts });
  const data = createDataService({ pool, manifests, logger, ...options.memberData });
  // Where the message log is installed, members are told of the privacy policy that names it.
  const policyAddress = async (guildId: string) => {
    if (!manifests.some(({ id }) => id === 'message-log')) return null;
    // Settings that cannot be read, which the service logs, leave the reply without the link.
    const stored = await configuration.readSettings({ guildId, moduleId: 'message-log' }).catch(() => null);
    return String(stored?.value['privacyPolicyUrl'] ?? '') || null;
  };
  return {
    alerts,
    data,
    configuration,
    ports: {
      authorize,
      isBlocked: blocks.isBlocked,
      isModuleEnabled: configuration.isModuleEnabled,
      checkCooldown: cooldowns.check,
      resolveLocale: preferences.resolveLocale,
    },
    services: { preferences, permissions, configuration, blocks, suspensions, alerts, data, policyAddress },
  };
}
