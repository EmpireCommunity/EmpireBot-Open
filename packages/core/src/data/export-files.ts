import type { ExportSection, Person } from '@empirecommunity/bot-contracts';

/** An export as JSON files no larger than an upload allows. */

export interface ExportFile {
  readonly name: string;
  readonly content: string;
}

export interface ModuleExport {
  readonly moduleId: string;
  readonly sections: readonly ExportSection[];
}

/** Well under every upload limit, so that one file never fills a whole request either. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

type Modules = Record<string, Record<string, unknown[]>>;

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
// Room for the header, and for the commas and brackets around what is added.
const HEADER_BYTES = 256;
const AROUND_BYTES = 8;

// Records are placed in order; a file is closed when the next one would not fit in it.
function pack(modules: readonly ModuleExport[], limit: number): Modules[] {
  const files: Modules[] = [{}];
  let size = HEADER_BYTES;
  for (const { moduleId, sections } of modules) {
    for (const { name, records } of sections) {
      for (const record of records) {
        const added = bytesOf(record) + bytesOf(moduleId) + bytesOf(name) + AROUND_BYTES;
        if (size + added > limit && size > HEADER_BYTES) {
          files.push({});
          size = HEADER_BYTES;
        }
        const file = files[files.length - 1] as Modules;
        ((file[moduleId] ??= {})[name] ??= []).push(record);
        size += added;
      }
    }
  }
  return files;
}

export function exportFiles(
  { guildId, userId }: Person,
  modules: readonly ModuleExport[],
  exportedAt: Date,
  maxBytes: number,
): ExportFile[] {
  const packed = pack(modules, Math.min(maxBytes, MAX_FILE_BYTES));
  return packed.map((content, index) => ({
    name: packed.length === 1 ? 'my-data.json' : `my-data-${index + 1}.json`,
    content: JSON.stringify({
      server: guildId,
      member: userId,
      exportedAt,
      part: index + 1,
      parts: packed.length,
      modules: content,
    }),
  }));
}
