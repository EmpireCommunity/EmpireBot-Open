import { describe, expect, it } from 'vitest';

import { exportFiles, MAX_FILE_BYTES } from './export-files.js';

const PERSON = { guildId: '1', userId: '10' };
const AT = new Date('2026-01-02T03:04:05.000Z');

const modules = (records: number, size: number) => [
  {
    moduleId: 'core',
    sections: [{ name: 'auditLog', records: Array.from({ length: records }, (_, n) => ({ n, text: 'é'.repeat(size) })) }],
  },
  { moduleId: 'sample', sections: [{ name: 'greetings', records: [{ greetings: 2 }] }] },
];

interface Content {
  readonly part: number;
  readonly parts: number;
  readonly modules: { core?: { auditLog: { n: number }[] }; sample?: { greetings: unknown[] } };
}
const parsed = (content: string) => JSON.parse(content) as Content;

describe('the files of an export', () => {
  it('is one file, saying whose data of which server it is', () => {
    const [file, ...rest] = exportFiles(PERSON, modules(2, 1), AT, MAX_FILE_BYTES);

    expect(rest).toEqual([]);
    expect(file?.name).toBe('my-data.json');
    expect(parsed(file?.content ?? '')).toMatchObject({
      server: '1',
      member: '10',
      exportedAt: AT.toISOString(),
      part: 1,
      parts: 1,
      modules: { sample: { greetings: [{ greetings: 2 }] } },
    });
  });

  it('splits by the bytes of the upload limit and loses no record', () => {
    const files = exportFiles(PERSON, modules(20, 100), AT, 1024);

    expect(files.length).toBeGreaterThan(1);
    expect(files.map(({ name }) => name)).toEqual(files.map((_, index) => `my-data-${index + 1}.json`));
    for (const { content } of files) expect(Buffer.byteLength(content)).toBeLessThanOrEqual(1024);
    const all = files.map(({ content }) => parsed(content));
    expect(all.map(({ part, parts }) => [part, parts])).toEqual(files.map((_, index) => [index + 1, files.length]));
    expect(all.flatMap(({ modules: held }) => held.core?.auditLog ?? []).map(({ n }) => n)).toEqual(
      Array.from({ length: 20 }, (_, n) => n),
    );
    expect(all.flatMap(({ modules: held }) => held.sample?.greetings ?? [])).toHaveLength(1);
  });

  it('gives a record larger than the limit a file of its own instead of dropping it', () => {
    const files = exportFiles(PERSON, modules(2, 1000), AT, 512);

    expect(files.flatMap(({ content }) => parsed(content).modules.core?.auditLog ?? [])).toHaveLength(2);
  });

  it('never makes a file larger than its own ceiling, whatever the upload limit', () => {
    const files = exportFiles(PERSON, modules(20, 300_000), AT, 100 * MAX_FILE_BYTES);

    expect(files.length).toBeGreaterThan(1);
    for (const { content } of files) expect(Buffer.byteLength(content)).toBeLessThanOrEqual(MAX_FILE_BYTES);
  });
});
