import type { DataField, ModuleData } from '@empirecommunity/bot-contracts';
import {
  eraseMemberOfServer,
  eraseServer,
  eraseStaffVerification,
  exportCoreData,
  lockDepartedMembers,
} from '@empirecommunity/bot-db';

/** What the core tables hold about people (docs/contracts/data.md, "Tables of F0"). */

const field = (
  table: string,
  column: string,
  onErase: DataField['onErase'],
  purpose: string,
  retention: string,
  keepReason?: string,
): DataField => ({ table, column, onErase, purpose, retention, ...(keepReason && { keepReason }) });

const MIRROR = 'while in the server, then the grace period';
const AUDIT = 'accountability';
const YEAR = '1 year';

// Small enough that a batch commits well within the statement timeout of whoever waits for one of its rows.
const PURGE_BATCH = 100;

const fields: readonly DataField[] = [
  field('guild', 'owner_id', 'keep', 'authorization', 'deleted with the server', 'authorization while the bot is there'),
  // Of someone still in the server the id and roles stay.
  field('member', 'user_id', 'delete', 'authorization', MIRROR),
  field('member', 'locale', 'delete', 'language of replies', MIRROR),
  field('member', 'gender', 'delete', 'wording of replies', MIRROR),
  field('member', 'pending', 'delete', 'to see rules screening end', MIRROR),
  field('member_role', 'user_id', 'delete', 'authorization', MIRROR),
  field('staff_verification', 'user_id', 'delete', 'authorization of sensitive actions', '30 days'),
  field('member_block', 'user_id', 'keep', 'protects the server', 'while active', 'a block is not escaped by erasing'),
  field('member_block', 'reason', 'keep', 'protects the server', 'while active', 'a block is not escaped by erasing'),
  field('member_block', 'author_id', 'anonymize', AUDIT, 'while the block is kept'),
  field('staff_suspension', 'user_id', 'keep', 'stops a misused account', 'while it stands, then 1 day', 'a suspension is not escaped by erasing'),
  field('staff_suspension', 'lifted_by', 'anonymize', AUDIT, 'with the suspension'),
  field('guild_module', 'updated_by', 'anonymize', AUDIT, 'deleted with the server'),
  field('guild_setting', 'updated_by', 'anonymize', AUDIT, 'deleted with the server'),
  field('audit_event', 'actor_id', 'anonymize', AUDIT, YEAR),
  field('audit_event', 'target_id', 'anonymize', AUDIT, YEAR),
  field('audit_event', 'reason', 'delete', AUDIT, YEAR),
  field('privacy_request', 'user_id', 'keep', 'proof of handling', YEAR, 'shows that the request was handled'),
  field('deletion_tombstone', 'user_id', 'keep', 'redoes a deletion', 'longer than any backup', 'survives a restore'),
];

export const coreData: ModuleData = {
  fields,
  export: ({ db }, person) => exportCoreData(db, person),
  async erase(context, person, _at, tx) {
    const report = await eraseMemberOfServer(tx, person, context.pseudonymOf(person));
    return { ...report, deleted: report.deleted + (await eraseStaffVerification(tx, person)) };
  },
  async purge(context, now, tx) {
    let deleted = 0;
    let anonymized = 0;
    // Leaving removes what an erase would, but not the two-factor record: that one is not of this server.
    for (const person of await lockDepartedMembers(tx, now, PURGE_BATCH)) {
      const report = await eraseMemberOfServer(tx, person, context.pseudonymOf(person));
      deleted += report.deleted;
      anonymized += report.anonymized;
    }
    return { deleted, anonymized };
  },
  eraseGuild: (_context, guildId, tx) => eraseServer(tx, guildId),
};
