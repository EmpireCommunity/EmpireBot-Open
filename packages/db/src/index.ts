import { fileURLToPath } from 'node:url';

import { type MigrationSeries, SHARED_SERIES } from './plan.js';

export const PACKAGE_NAME = '@empirecommunity/bot-db';

/** The migrations this package ships. A downstream project adds its own series. */
export const sharedMigrations: MigrationSeries = {
  name: SHARED_SERIES,
  directory: fileURLToPath(new URL('../migrations', import.meta.url)),
};

export {
  deleteAbandonedNotices,
  deleteNotices,
  deleteOrdinaryNotices,
  loadActiveGuilds,
  loadAlertDestination,
  loadChannelType,
  loadNoticeGuilds,
  loadWaitingNotices,
  saveAlertChannel,
  takeWaitingNotices,
} from './alerts.js';
export type {
  AlertDestination,
  CountedNotices,
  DeclaredNames,
  NoticeCount,
  NoticeScope,
  WaitingNotice,
} from './alerts.js';
export { insertDeniedAttempt, insertRuleDeletion } from './audit.js';
export { loadAuthorizationFacts, loadStaffMember } from './authorization.js';
export type { StaffMemberFacts } from './authorization.js';
export { createPool, DatabaseRejectedError, errorCode, pingDatabase, waitForDatabase } from './connection.js';
export type { Client, ConnectionSettings, Pool, WaitOptions } from './connection.js';
export {
  loadCooldownFacts,
  loadGuildSubjects,
  loadModuleSwitch,
  loadRoleStanding,
  loadSetting,
  saveModuleSwitch,
  saveSetting,
} from './guild-config.js';
export type { NewSetting } from './guild-config.js';
export { grantJobsRights, JOBS_SCHEMA } from './jobs-rights.js';
export {
  eraseMemberOfServer,
  eraseServer,
  eraseStaffVerification,
  exportCoreData,
  loadDueServers,
  lockDepartedMembers,
  lockDueServer,
  purgeByAge,
} from './member-data.js';
export {
  isMemberBlocked,
  loadBlockedMembers,
  loadLocaleFacts,
  removeMemberBlock,
  saveMemberBlock,
  saveMemberPreferences,
} from './member-state.js';
export type { NewBlock } from './member-state.js';
export { changePermissionSet, loadPermissionSet } from './permission-set.js';
export type { PermissionOutcome, PermissionPlan } from './permission-set.js';
export { runMigrations, withOwnerSession } from './migrate.js';
export type { OwnerSession } from './migrate.js';
export { createMirrorStore, markMirrorStale } from './mirror.js';
export { MigrationError, planMigrations, readSeries } from './plan.js';
export type { AppliedMigration, Migration, MigrationSeries, SeriesFiles } from './plan.js';
export { loadMessageLogRetentionDays, setCaseRetention, setMemberGraceDays, setMessageLogRetention } from './retention.js';
export { eraseFromAutomodState, eraseServerAutomodState, exportAutomodState } from './automod-data.js';
export {
  eraseFromMessageLog,
  eraseServerMessageLog,
  expireMessageLog,
  exportMessageLog,
  MAX_VERSIONS,
  PURGE_MESSAGES,
  purgeMessageLog,
  writeMessageLog,
} from './message-log.js';
export { personFilter } from './person.js';
export type { PersonFilter } from './person.js';
export {
  closeExportRequest,
  completeEraseRequest,
  confirmEraseRequest,
  databaseNow,
  hasTombstone,
  loadPendingErase,
  loadPendingEraseIds,
  loadTombstones,
  openEraseRequest,
  openExportRequest,
  saveTombstone,
} from './privacy.js';
export type { EraseConfirmation, PendingErase, Tombstone } from './privacy.js';
export {
  deleteDepartedGreetings,
  deleteGreetings,
  deleteServerGreetings,
  loadGreetings,
  recordGreeting,
  sampleMigrations,
} from './sample.js';
export { lockRevision, transaction } from './transaction.js';
export { assertApplicationRole, BOT_ROLE, ElevatedRoleError, loudLogSettings, OWNER_ROLE } from './roles.js';
export { loadStaffFacts, recordStaffVerification, removeStaffVerification } from './staff-verification.js';
export type { StaffFacts, StaffServer } from './staff-verification.js';
export {
  liftSuspension,
  loadServerOwner,
  loadUnannouncedSuspensions,
  markSuspensionAnnounced,
} from './suspensions.js';
export type { PendingSuspension } from './suspensions.js';
export { eraseFromCases, eraseServerCases, exportCases, purgeCases } from './moderation-data.js';
export {
  areRuleBansStopped,
  loadBanSaver,
  clearUndo,
  closeCase,
  findCase,
  findCaseByRequest,
  findOpenCase,
  findPendingCase,
  loadCasesToReconcile,
  loadDueBans,
  loadUntoldBans,
  markBansTold,
  loadPendingCases,
  readHistory,
  recordUndoFailure,
  requestUndo,
  reserveCase,
  recordRuleBans,
  resumeRuleBans,
  setMessageSent,
  settleCase,
  voidCase,
} from './moderation.js';
export type { CaseAudit, CaseHistory, CaseSubject, Reservation, Reserved, Settlement, UntoldBan } from './moderation.js';
export { loadHiddenChannelIds, loadMemberPending, loadServerRoles, loadServerSummary } from './joining.js';
export type { ServerRoles } from './joining.js';
