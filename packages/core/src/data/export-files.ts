import type { ExportSection, Person } from '@empirecommunity/bot-contracts';

/** An export as JSON files no larger than an upload allows. */

export interface ExportFile {
  readonly name: string;
  readonly content: string;
}

export interface ModuleExport {
  readonly moduleId: string;
  /** A module with much to say gives it in parts: sections of one name are joined. */
  readonly sections: Iterable<ExportSection> | AsyncIterable<ExportSection>;
}

/** Well under every upload limit, so that one file never fills a whole request either. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

type Modules = Record<string, Record<string, unknown[]>>;

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
// Room for the header, and for the commas and brackets around what is added.
const HEADER_BYTES = 256;
const AROUND_BYTES = 8;

/**
 * Records are placed in order; a file is closed when the next one would not fit in it, and is handed over before more is
 * read, so that no more than one file is ever held. How many there will be is not known ahead.
 */
export async function* exportFiles(
  { guildId, userId }: Person,
  modules: Iterable<ModuleExport> | AsyncIterable<ModuleExport>,
  exportedAt: Date,
  maxBytes: number,
): AsyncGenerator<ExportFile, void, undefined> {
  const limit = Math.min(maxBytes, MAX_FILE_BYTES);
  let held: Modules = {};
  let size = HEADER_BYTES;
  let part = 0;
  const close = (): ExportFile => {
    part += 1;
    const content = JSON.stringify({ server: guildId, member: userId, exportedAt, part, modules: held });
    held = {};
    size = HEADER_BYTES;
    return { name: `my-data-${part}.json`, content };
  };
  for await (const { moduleId, sections } of modules) {
    for await (const { name, records } of sections) {
      for (const record of records) {
        const added = bytesOf(record) + bytesOf(moduleId) + bytesOf(name) + AROUND_BYTES;
        if (size + added > limit && size > HEADER_BYTES) yield close();
        ((held[moduleId] ??= {})[name] ??= []).push(record);
        size += added;
      }
    }
  }
  yield close();
}
