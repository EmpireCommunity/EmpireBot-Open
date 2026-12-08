// The root entry never loads pg-boss: queues are the subpath "bot-core/queues".
export const PACKAGE_NAME = '@empirecommunity/bot-core';

export { ConfigError, EXIT_CONFIG } from './config/error.js';
export type { ConfigProblem } from './config/error.js';
export { loadBotConfig, loadMigrateConfig, loadWebConfig, LOG_LEVELS } from './config/load.js';
export type {
  BotConfig,
  DatabaseSettings,
  LogLevel,
  MigrateConfig,
  ProcessName,
  WebConfig,
} from './config/load.js';
export { healthReport, startHealthServer } from './health.js';
export type { HealthCheck, HealthServer } from './health.js';
export { createLogger, errorSummary } from './logger.js';
export type { LogFields, Logger } from './logger.js';
export { coreManifest } from './manifest.js';
export {
  connectionSettings,
  exitCodeFor,
  guardProcess,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
} from './runtime.js';
export { REDACTED, Secret } from './secret.js';
