export const SUPPORTED_LOCALES = ["pt-BR", "en"] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export { auditReason } from "./audit-reason.js";
export { BAN_PAGE_SIZE } from "./moderation.js";
export type {
  Authorize,
  AuthorizationRequest,
  AuthorizationResult,
  InteractionContext,
  RolePurpose,
  RoleTarget,
  MemberActor,
  PanelActor,
  SystemActor,
} from "./authorization.js";
export type {
  AuthorizationFacts,
  AuthorizationQuery,
  DeniedAttempt,
  FactRole,
  FactRule,
} from "./facts.js";
export type {
  AutocompleteChoice,
  AutocompleteContext,
  AutocompleteHandler,
  BotPart,
  ButtonSpec,
  CommandContext,
  CommandHandler,
  ComponentContext,
  ComponentHandler,
  HandlerContext,
  MessageParams,
  MemberHandler,
  MessageLine,
  MessageSpec,
  ModalContext,
  ModalHandler,
  ModalSpec,
  OptionValues,
  ReplyFile,
  ReplyingContext,
  ReplySpec,
  SelectOption,
  SelectSpec,
} from "./bot-part.js";
export {
  capabilityDeclarationSchema,
  capabilityKeySchema,
  commandDeclarationSchema,
  commandKeySchema,
  componentDeclarationSchema,
} from "./commands.js";
export type {
  CapabilityDeclaration,
  CommandDeclaration,
  CommandOptionDeclaration,
  ComponentDeclaration,
  ModalFieldDeclaration,
} from "./commands.js";
export { moduleDataSchema, NO_MEMBER_DATA } from "./data.js";
export type {
  DataClient,
  DataContext,
  DataField,
  DataReport,
  ExportSection,
  ModuleData,
  Person,
} from "./data.js";
export {
  buildCustomId,
  CUSTOM_ID_VERSION,
  MAX_CUSTOM_ID_LENGTH,
  parseCustomId,
} from "./custom-id.js";
export type { CustomIdParts } from "./custom-id.js";
export type { ChangeNotice, LostCommand } from "./alerts.js";
export { INTENT_NAMES } from "./intents.js";
export type { IntentName } from "./intents.js";
export type {
  ConsumedMessage,
  GuardedMessage,
  MessageAction,
  MessageHandler,
  MessageLocation,
  RecordedEvent,
  Removal,
} from "./messages.js";
export type {
  MemberArrival,
  MemberDeparture,
  MirrorChannel,
  MirrorGuild,
  MirrorGuildDetails,
  MirrorMember,
  MirrorOverwrite,
  MirrorRole,
  MirrorShard,
  MirrorStore,
} from "./mirror.js";
export {
  MAX_JOB_RETENTION_SECONDS,
  moduleManifestSchema,
  queueDeclarationSchema,
  queueOptionsSchema,
  settingsDeclarationSchema,
} from "./module.js";
export type {
  ModuleManifest,
  QueueDeclaration,
  QueueOptions,
  SettingsDeclaration,
} from "./module.js";
export type {
  AuditEntry,
  CooldownFacts,
  Gender,
  LocaleFacts,
  MemberPreferences,
  PermissionChanges,
  PermissionSnapshot,
  RoleHolders,
  StaffAudit,
  StoredSetting,
} from "./records.js";
export {
  commandRuleSchema,
  grantSchema,
  MAX_RULE_ENTRIES,
  permissionSetSchema,
} from "./permission-set.js";
export type {
  CommandRuleEntry,
  GrantEntry,
  PermissionSet,
} from "./permission-set.js";
export type { ChannelOverwrite, ChannelOverwrites, RolePort } from "./roles.js";
export type {
  CallOptions,
  CallResult,
  CaseClosure,
  CaseState,
  ModerationCase,
  ModerationPort,
  ModerationStaffPort,
  PunishmentKind,
  StaffNotice,
} from "./moderation.js";
