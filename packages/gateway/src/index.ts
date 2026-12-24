export const PACKAGE_NAME = '@empirecommunity/bot-gateway';

export { createBotApp } from './app.js';
export type { BotApp, BotAppOptions } from './app.js';
export { deployCommands, parseDeployArguments } from './deploy.js';
export type { CommandDiff, DeployOptions, DeployTarget } from './deploy.js';
export { intentsOf } from './intents.js';
export type { GatewayPorts } from './ports.js';
export { createRegistry } from './registry.js';
export type { InstalledModule } from './registry.js';
export type { CoreServices } from './core-commands.js';
export { escapeText } from './render.js';
export type { AutomodPort } from './automod-port.js';
