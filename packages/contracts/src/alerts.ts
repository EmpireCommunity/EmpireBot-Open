/** What staff are told about changes of configuration (docs/contracts/jobs.md, "Change alerts"). Types only. */

/** One change the database recorded. `key` and `dbRole` come from the database and are shown only after a check. */
export interface ChangeNotice {
  readonly id: string;
  readonly table: string;
  readonly operation: string;
  readonly key: Readonly<Record<string, unknown>>;
  /** The database role that made the change. */
  readonly dbRole: string;
}

/** A command whose last existing allowed role, or channel, was just removed: it now refuses everyone. */
export interface LostCommand {
  readonly commandKey: string;
  readonly subjectType: 'role' | 'channel';
  /** The allowed ones that were removed. */
  readonly subjectIds: readonly string[];
}
