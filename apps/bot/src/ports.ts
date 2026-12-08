import type { GatewayPorts } from '@empirecommunity/bot-gateway';
import { toLocale } from '@empirecommunity/bot-i18n';

/**
 * Stand-ins until the permission system exists. They fail closed where it matters: every capability is denied, and
 * only commands declared public run. Nobody is blocked, every installed module is on and there is no cooldown.
 * No release and no database with real data before they are replaced.
 */
export const interimPorts: GatewayPorts = {
  isBlocked: async () => false,
  isModuleEnabled: async () => true,
  authorize: async (request) =>
    request.public === true && request.capability === undefined
      ? { allowed: true }
      : { allowed: false, reasonKey: 'errors.denied' },
  checkCooldown: async () => ({ allowed: true }),
  resolveLocale: async ({ userLocale, guildLocale }) => ({
    member: toLocale(userLocale),
    guild: toLocale(guildLocale),
  }),
};
