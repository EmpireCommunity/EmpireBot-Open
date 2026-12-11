import type { GatewayPorts } from '@empirecommunity/bot-gateway';
import { toLocale } from '@empirecommunity/bot-i18n';

/**
 * The permission check is the real one. The rest are stand-ins until their services exist: nobody is blocked, every
 * installed module is on and there is no cooldown. No release and no database with real data before they are replaced.
 */
export const createPorts = (authorize: GatewayPorts['authorize']): GatewayPorts => ({
  authorize,
  isBlocked: async () => false,
  isModuleEnabled: async () => true,
  checkCooldown: async () => ({ allowed: true }),
  resolveLocale: async ({ userLocale, guildLocale }) => ({
    member: toLocale(userLocale),
    guild: toLocale(guildLocale),
  }),
});
