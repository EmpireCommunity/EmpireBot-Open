import { z } from 'zod';

/**
 * The data about people a module holds, and what the bot does with it (docs/contracts/data.md, "Data hooks"). Every
 * manifest declares it, so that export, erase and purge reach every installed module, enabled or not.
 */

/** A member of one server. */
export interface Person {
  readonly guildId: string;
  readonly userId: string;
}

/** What a hook runs its queries with: inside the transaction of the caller, when it is given one. */
export interface DataClient {
  query<Row extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

export interface DataContext {
  /** Reads outside a transaction, for an export. */
  readonly db: DataClient;
  /** What stands for this person in records that stay: `p:` and 64 hex digits, different in every server. */
  pseudonymOf(person: Person): string;
}

export interface ExportSection {
  /** A code, such as a table name. */
  readonly name: string;
  /** Data of the member who asked only: no id or text of anyone else. */
  readonly records: readonly Readonly<Record<string, unknown>>[];
}

/** How many rows went and how many lost their link to a person. */
export interface DataReport {
  readonly deleted: number;
  readonly anonymized: number;
}

export interface DataField {
  readonly table: string;
  readonly column: string;
  readonly purpose: string;
  readonly retention: string;
  readonly onErase: 'delete' | 'anonymize' | 'keep';
  /** Why it stays; required with "keep". */
  readonly keepReason?: string;
  readonly keepFor?: string;
}

/** Every hook is idempotent, and takes its time from the caller: a later run does not move a date it set. */
export interface ModuleData {
  readonly fields: readonly DataField[];
  /**
   * A hook that may hold much gives it a part at a time: the next is asked for once the one before is in a file, and
   * sections of one name are joined.
   */
  export(context: DataContext, person: Person): Promise<readonly ExportSection[]> | AsyncIterable<ExportSection>;
  /** `at` is when the deletion was asked for, also when its tombstone is applied again. */
  erase(context: DataContext, person: Person, at: Date, tx: DataClient): Promise<DataReport>;
  /**
   * What retention removes by now: data of members whose grace has passed, and what the module keeps for a time. It is
   * run again, each run committed, until `deleted` is 0: a run does a bounded part, and counts only rows it removed.
   */
  purge(context: DataContext, now: Date, tx: DataClient): Promise<DataReport>;
  /**
   * The part of `purge` that goes by the age of the row alone, run again in the same way. It is what runs on a restored
   * database, whose departures and settings may be out of date: a module without it removes nothing there.
   */
  expire?(context: DataContext, now: Date, tx: DataClient): Promise<DataReport>;
  /** Everything of a server the bot was removed from. */
  eraseGuild(context: DataContext, guildId: string, tx: DataClient): Promise<void>;
}

const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
const text = z.string().min(1);
const hook = <Hook>() => z.custom<Hook>((value) => typeof value === 'function', 'a data hook is a function');

const fieldSchema = z
  .strictObject({
    table: z.string().regex(IDENTIFIER),
    column: z.string().regex(IDENTIFIER),
    purpose: text,
    retention: text,
    onErase: z.enum(['delete', 'anonymize', 'keep']),
    keepReason: text.optional(),
    keepFor: text.optional(),
  })
  .refine((field) => field.onErase !== 'keep' || field.keepReason !== undefined, 'a kept field says why');

export const moduleDataSchema = z.strictObject({
  fields: z.array(fieldSchema),
  export: hook<ModuleData['export']>(),
  erase: hook<ModuleData['erase']>(),
  purge: hook<ModuleData['purge']>(),
  expire: hook<NonNullable<ModuleData['expire']>>().optional(),
  eraseGuild: hook<ModuleData['eraseGuild']>(),
});

const nothing = async () => ({ deleted: 0, anonymized: 0 });

/** For a module that holds no data about people. */
export const NO_MEMBER_DATA: ModuleData = {
  fields: [],
  export: async () => [],
  erase: nothing,
  purge: nothing,
  eraseGuild: async () => undefined,
};
