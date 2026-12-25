// The root entry never loads pg-boss: queues are the subpath "bot-core/queues".
export const PACKAGE_NAME = '@empirecommunity/bot-core';

export type { AlertLine } from './alerts/classify.js';
export { ALERT_CHANNEL_TYPES, createAlertService } from './alerts/service.js';
export type { AlertOptions, AlertSender, AlertService, AlertTarget } from './alerts/service.js';
export { createAuthorizer } from './authorization/authorizer.js';
export type { Authorizer, AuthorizerOptions } from './authorization/authorizer.js';
export { acceptsNoCommandRule, skipsBlockAndModuleSwitch } from './authorization/exemptions.js';
export { channelPermissions } from './authorization/channel-access.js';
export { effectivePermissions, highestPosition } from './authorization/roles.js';
export {
  DANGEROUS_PERMISSIONS,
  KNOWN_PERMISSIONS,
  MEMBER_PERMISSIONS,
  STAFF_PERMISSIONS,
  VIEW_AND_SPEAK_PERMISSIONS,
} from './authorization/permissions.js';
export { holdsStaffCapability, isStaffMember, isStaffRole } from './authorization/staff.js';
export type { StaffHolding, StaffHoldingOptions } from './authorization/staff.js';
export { ConfigError, EXIT_CONFIG } from './config/error.js';
export type { ConfigProblem } from './config/error.js';
export { DEFAULT_AUTOMOD_LIMIT, loadBotConfig, loadMigrateConfig, loadWebConfig, LOG_LEVELS } from './config/load.js';
export type {
  AlertVolume,
  AppProfile,
  BotConfig,
  DatabaseSettings,
  LogLevel,
  MigrateConfig,
  ProcessName,
  StaffSecurity,
  WebConfig,
} from './config/load.js';
export type { AddressRange, EdgeAccess, ProxyTrust, WebListener } from './config/web.js';
export { createDataService } from './data/service.js';
export type { DataService, DataServiceOptions, ExportOutcome } from './data/service.js';
export type { ExportFile } from './data/export-files.js';
export {
  checkTombstonePeriod,
  mergeTombstones,
  parseTombstones,
  TombstoneFileError,
  tombstoneFile,
} from './data/tombstones.js';
export { healthReport, startHealthServer } from './health.js';
export type { HealthCheck, HealthServer } from './health.js';
export { createLogger, errorSummary } from './logger.js';
export type { LogFields, Logger } from './logger.js';
export { createMemberWindows, MEMBER_WINDOW_LIMITS } from './member-windows.js';
export type { MemberWindowLimits, MemberWindows } from './member-windows.js';
export { BLOCK_DURATIONS, coreManifest, coreSettingsSchema } from './manifest.js';
export { createBlockService } from './services/blocking.js';
export type { BlockRequest, BlockService } from './services/blocking.js';
export { createConfigurationService, InvalidSettingsError } from './services/configuration.js';
export type { ConfigurationService, ModuleSwitch, Settings } from './services/configuration.js';
export { createCooldownService } from './services/cooldown.js';
export type { CooldownQuery, CooldownResult } from './services/cooldown.js';
export { createPermissionService } from './services/permissions.js';
export type { PermissionService } from './services/permissions.js';
export { MAX_SELECTION } from './services/permission-selection.js';
export type {
  PermissionEdit,
  PermissionSubject,
  SubjectEntry,
  SubjectType,
} from './services/permission-selection.js';
export { createPreferenceService } from './services/preferences.js';
export type { LocaleQuery, Locales, PreferenceService } from './services/preferences.js';
export type { Failure, Outcome, Staff } from './services/staff.js';
export { requestFor } from './services/staff.js';
export {
  connectionSettings,
  exitCodeFor,
  guardProcess,
  openApplicationDatabase,
  runProcess,
  shutdownSignal,
} from './runtime.js';
export { REDACTED, Secret } from './secret.js';
export { createSuspensionService } from './services/suspensions.js';
export type { SuspensionService } from './services/suspensions.js';
