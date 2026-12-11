// The root entry never loads pg-boss: queues are the subpath "bot-core/queues".
export const PACKAGE_NAME = '@empirecommunity/bot-core';

export { createAuthorizer } from './authorization/authorizer.js';
export type { Authorizer, AuthorizerOptions } from './authorization/authorizer.js';
export { acceptsNoCommandRule, skipsBlockAndModuleSwitch } from './authorization/exemptions.js';
export { DANGEROUS_PERMISSIONS, VIEW_AND_SPEAK_PERMISSIONS } from './authorization/permissions.js';
export { ConfigError, EXIT_CONFIG } from './config/error.js';
export type { ConfigProblem } from './config/error.js';
export { loadBotConfig, loadMigrateConfig, loadWebConfig, LOG_LEVELS } from './config/load.js';
export type {
  AppProfile,
  BotConfig,
  DatabaseSettings,
  LogLevel,
  MigrateConfig,
  ProcessName,
  StaffSecurity,
  WebConfig,
} from './config/load.js';
export { healthReport, startHealthServer } from './health.js';
export type { HealthCheck, HealthServer } from './health.js';
export { createLogger, errorSummary } from './logger.js';
export type { LogFields, Logger } from './logger.js';
export { coreManifest, coreSettingsSchema } from './manifest.js';
export { createBlockService } from './services/blocking.js';
export type { BlockRequest, BlockService } from './services/blocking.js';
export { createConfigurationService, InvalidSettingsError } from './services/configuration.js';
export type { ConfigurationService, Settings } from './services/configuration.js';
export { createCooldownService } from './services/cooldown.js';
export type { CooldownQuery, CooldownResult } from './services/cooldown.js';
export { createPermissionService } from './services/permissions.js';
export type { PermissionService } from './services/permissions.js';
export { createPreferenceService } from './services/preferences.js';
export type { LocaleQuery, Locales, PreferenceService } from './services/preferences.js';
export type { Outcome, Staff } from './services/staff.js';
export {
  connectionSettings,
  exitCodeFor,
  guardProcess,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
} from './runtime.js';
export { REDACTED, Secret } from './secret.js';
