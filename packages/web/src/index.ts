export const PACKAGE_NAME = '@empirecommunity/bot-web';
export { createWebApp, redirectUriOf } from './app.js';
export type { WebAppOptions } from './app.js';
export { createDiscordLogin } from './discord.js';
export type {
  CurrentUser,
  DiscordFailure,
  DiscordLogin,
  DiscordLoginOptions,
  Exchange,
  Revocation,
} from './discord.js';
