import type { ModuleManifest, RolePort } from '@empirecommunity/bot-contracts';
import type { AlertService, Authorizer, ConfigurationService, Logger } from '@empirecommunity/bot-core';
import { loadMemberPending, type Pool } from '@empirecommunity/bot-db';
import { botManagesRoles, createJoinQueue, createRoleService, createRoleSetup } from '@empirecommunity/bot-domain';
import type { BotApp } from '@empirecommunity/bot-gateway';
import { panelMessage, type RoleServices, verificationMessage } from '@empirecommunity/bot-modules/roles/bot';

/** What the roles module asks for, built over an application that is created after it. */
export function composeRoles(options: {
  readonly pool: Pool;
  readonly authorizer: Pick<Authorizer, 'authorize'>;
  readonly configuration: ConfigurationService;
  readonly alerts: Pick<AlertService, 'tell'>;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly logger: Logger;
  /** Undefined until the application exists; every call to Discord fails then. */
  readonly app: () => BotApp | undefined;
}): RoleServices {
  const { pool, authorizer, configuration, alerts, manifests, logger } = options;
  const app = () => {
    const found = options.app();
    if (!found) throw new Error('the bot has not started');
    return found;
  };
  const port: RolePort = {
    channels: async (guildId, signal) => app().roles.channels(guildId, signal),
    member: async (person, signal) => app().roles.member(person, signal),
    addRole: async (person, roleId, call) => app().roles.addRole(person, roleId, call),
    removeRole: async (person, roleId, call) => app().roles.removeRole(person, roleId, call),
  };
  const roles = createRoleService({
    authorizer,
    port,
    configuration,
    alerts,
    logger,
    pending: (person) => loadMemberPending(pool, person),
    botMayGive: (guildId) => botManagesRoles(pool, guildId, options.app()?.botUserId()),
  });
  const setup = createRoleSetup({
    pool,
    configuration,
    channels: port.channels,
    botUserId: () => options.app()?.botUserId(),
    post: async (guildId, channelId, signal) =>
      app().postMessage(guildId, channelId, 'roles', verificationMessage, signal),
    postPanel: async (guildId, channelId, shown, signal) =>
      app().postMessage(guildId, channelId, 'roles', panelMessage(shown), signal),
    deletePost: async (guildId, channelId, messageId, signal) =>
      app().deleteMessage(guildId, channelId, messageId, signal),
    alerts,
    sensitive: manifests.flatMap(({ capabilities = [] }) =>
      capabilities.filter(({ sensitive }) => sensitive).map(({ key }) => key),
    ),
    logger,
  });
  return { roles, setup, joins: createJoinQueue({ roles, configuration, alerts, logger }) };
}
