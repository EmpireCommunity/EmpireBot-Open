import { describe, expect, it } from 'vitest';

import { collect } from '../testkit/database.testkit.js';
import { exportFiles, MAX_FILE_BYTES } from './export-files.js';

const PERSON = { guildId: '1', userId: '10' };
const AT = new Date('2026-01-02T03:04:05.000Z');

const filesOf = (...args: Parameters<typeof exportFiles>) => collect(exportFiles(...args));

const modules = (records: number, size: number) => [
  {
    moduleId: 'core',
    sections: [{ name: 'auditLog', records: Array.from({ length: records }, (_, n) => ({ n, text: 'é'.repeat(size) })) }],
  },
  { moduleId: 'sample', sections: [{ name: 'greetings', records: [{ greetings: 2 }] }] },
];

interface Content {
  readonly part: number;
  readonly modules: { core?: { auditLog: { n: number }[] }; sample?: { greetings: unknown[] } };
}
const parsed = (content: string) => JSON.parse(content) as Content;

describe('the files of an export', () => {
  it('is one file, saying whose data of which server it is', async () => {
    const [file, ...rest] = await filesOf(PERSON, modules(2, 1), AT, MAX_FILE_BYTES);

    expect(rest).toEqual([]);
    expect(file?.name).toBe('my-data-1.json');
    expect(parsed(file?.content ?? '')).toMatchObject({
      server: '1',
      member: '10',
      exportedAt: AT.toISOString(),
      part: 1,
      modules: { sample: { greetings: [{ greetings: 2 }] } },
    });
  });

  it('splits by the bytes of the upload limit and loses no record', async () => {
    const files = await filesOf(PERSON, modules(20, 100), AT, 1024);

    expect(files.length).toBeGreaterThan(1);
    expect(files.map(({ name }) => name)).toEqual(files.map((_, index) => `my-data-${index + 1}.json`));
    for (const { content } of files) expect(Buffer.byteLength(content)).toBeLessThanOrEqual(1024);
    const all = files.map(({ content }) => parsed(content));
    expect(all.map(({ part }) => part)).toEqual(files.map((_, index) => index + 1));
    expect(all.flatMap(({ modules: held }) => held.core?.auditLog ?? []).map(({ n }) => n)).toEqual(
      Array.from({ length: 20 }, (_, n) => n),
    );
    expect(all.flatMap(({ modules: held }) => held.sample?.greetings ?? [])).toHaveLength(1);
  });

  it('gives a record larger than the limit a file of its own instead of dropping it', async () => {
    const files = await filesOf(PERSON, modules(2, 1000), AT, 512);

    expect(files.flatMap(({ content }) => parsed(content).modules.core?.auditLog ?? [])).toHaveLength(2);
  });

  it('hands a file over before it reads more than the next record', async () => {
    let read = 0;
    async function* pages() {
      while (read < 1000) {
        read += 1;
        yield { name: 'messages', records: [{ n: read, text: 'x'.repeat(100) }] };
      }
    }
    const files = exportFiles(PERSON, [{ moduleId: 'message-log', sections: pages() }], AT, 1024);

    await files.next();

    expect(read).toBeLessThan(10);
  });

  it('never makes a file larger than its own ceiling, whatever the upload limit', async () => {
    const files = await filesOf(PERSON, modules(20, 300_000), AT, 100 * MAX_FILE_BYTES);

    expect(files.length).toBeGreaterThan(1);
    for (const { content } of files) expect(Buffer.byteLength(content)).toBeLessThanOrEqual(MAX_FILE_BYTES);
  });
});
