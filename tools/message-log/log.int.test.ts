// The message log at rest, on a real PostgreSQL with the rights of bot: what is stored and what never is, erase, purge,
// export, and that the text of a member reaches no other place. It lives here because it joins the core, a module and
// the gateway.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installedManifests } from '../../apps/bot/src/modules.js';
import { runTombstones } from '../../apps/bot/src/tombstone-file.js';
import type { DataClient, ExportSection, ModuleManifest, RecordedEvent } from '../../packages/contracts/src/index.js';
import { ConfigError } from '../../packages/core/src/config/error.js';
import { createDataService, type DataServiceOptions } from '../../packages/core/src/data/service.js';
import { checkTombstonePeriod } from '../../packages/core/src/data/tombstones.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { Secret } from '../../packages/core/src/secret.js';
import {
  collect,
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import {
  exportMessageLog,
  purgeMessageLog,
  sharedMigrations,
  writeMessageLog,
} from '../../packages/db/src/index.js';
import { sampleMigrations } from '../../packages/db/src/sample.js';
import { createMessagePipeline } from '../../packages/gateway/src/message-pipeline.js';
import { messageLogData } from '../../packages/modules/src/message-log/data.js';

// The length of a Discord id of today: what takes a shorter one only would pass with made-up ids.
const id = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const HERE = id(1);
const THERE = id(2);
const MEMBER = id(10);
const ANOTHER = id(11);
const CHANNEL = id(500);
const IGNORED = id(501);
const NOTICES = id(502);
const CATEGORY = id(600);
/** The largest number the database holds, and one past it. */
const LARGEST = '9223372036854775807';
const TOO_LARGE = '9223372036854775808';
const DAY = 86_400_000;
// The CI job also looks for it in the log of the database.
const MARKED = 'qx7-marked-text';
const POLICY = 'https://example.org/privacy';

const manifests: readonly ModuleManifest[] = [coreManifest, ...installedManifests];
const lines: string[] = [];
let database: TestDatabase;

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

const count = async (table: string, where = 'true') =>
  Number((await query(`SELECT count(*) AS n FROM empirebot.${table} WHERE ${where}`))[0]?.['n']);

let sequence = 0;
/** A message id of a time: what says when it was posted. */
const idAt = (at: number) => String(((BigInt(at) - 1_420_070_400_000n) << 22n) + BigInt((sequence += 1)));

type Created = Extract<RecordedEvent, { kind: 'created' }>;

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
}

const created = (fields: Partial<Created> = {}): Created => {
  const at = fields.postedAt ?? Date.now();
  return {
    kind: 'created',
    guildId: HERE,
    messageId: idAt(at),
    channelId: CHANNEL,
    threadParentId: null,
    categoryId: CATEGORY,
    authorId: MEMBER,
    postedAt: at,
    content: 'first',
    attachments: 0,
    stickers: 0,
    forwarded: false,
    ...fields,
  };
};

const edited = ({ guildId, channelId, messageId }: Created, content: string, editedAt = Date.now()): RecordedEvent => ({
  kind: 'edited',
  guildId,
  channelId,
  messageId,
  content,
  editedAt,
});

const deleted = (...messageIds: string[]): RecordedEvent => ({
  kind: 'deleted',
  guildId: HERE,
  channelId: CHANNEL,
  messageIds,
  bulk: messageIds.length > 1,
});

const write = (...events: RecordedEvent[]) => writeMessageLog(database.pool('empirebot_bot'), events);

function service(overrides: Partial<DataServiceOptions> = {}) {
  return createDataService({
    pool: database.pool('empirebot_bot'),
    manifests,
    pseudonymKey: new Secret('synthetic-key'.repeat(3)),
    tombstoneDays: 45,
    enqueueErase: async () => undefined,
    logger: silentLogger(lines),
    ...overrides,
  });
}

async function eraseMember(userId = MEMBER) {
  const data = service();
  const person = { guildId: HERE, userId };
  const requestId = await data.requestErase(person);
  expect(await data.confirmErase(person, requestId)).toEqual({ status: 'confirmed' });
  await data.runErase(requestId);
}

const settings = (guildId: string, value: Record<string, unknown>, version = 1) =>
  query(
    `INSERT INTO empirebot.guild_setting (guild_id, module_id, schema_version, data, updated_at)
     VALUES ($1, 'message-log', $2, $3, '2020-01-01')
     ON CONFLICT (guild_id, module_id) DO UPDATE SET data = excluded.data, schema_version = excluded.schema_version`,
    [guildId, version, JSON.stringify(value)],
  );

const RECORDING = { privacyPolicyUrl: POLICY, ignoredChannelIds: [IGNORED], noticeChannelId: NOTICES };

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { series: [sharedMigrations, sampleMigrations], manifests: [...manifests] });
});
afterAll(() => database.drop());

beforeEach(async () => {
  for (const table of [
    'message_log_message',
    'automod_state',
    'guild_setting',
    'guild_module',
    'guild_channel',
    'member',
    'privacy_request',
    'deletion_tombstone',
    'audit_event',
    'change_notice',
    'guild',
  ]) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  for (const guildId of [HERE, THERE]) {
    await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', 90)`, [guildId]);
    await query(
      `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled, updated_at)
       VALUES ($1, 'message-log', true, '2020-01-01')`,
      [guildId],
    );
    await settings(guildId, RECORDING);
  }
  lines.length = 0;
});

describe('what the log stores', () => {
  it('keeps the first and the latest earlier texts of a message, and marks it deleted', async () => {
    const message = created({ content: 'text 0' });
    await write(message);

    for (let index = 1; index <= 12; index += 1) await write(edited(message, `text ${index}`, message.postedAt + index));
    // The same text, and an edit that arrives late.
    await write(edited(message, 'text 12', message.postedAt + 20), edited(message, 'text 3', message.postedAt + 3));
    await write(deleted(message.messageId, idAt(Date.now())));

    const versions = await query('SELECT content FROM empirebot.message_log_version ORDER BY ordinal');
    expect(versions.map(({ content }) => content)).toEqual(
      [0, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((index) => `text ${index}`),
    );
    expect(await query('SELECT content, deleted_at IS NOT NULL AS gone FROM empirebot.message_log_message')).toEqual([
      { content: 'text 12', gone: true },
    ]);
  });

  it('marks what a rule removed, whichever of the two deletions comes first', async () => {
    const first = created();
    const second = created();
    await write(first, second);
    const removal = (messageId: string): RecordedEvent => ({
      kind: 'removed',
      guildId: HERE,
      rule: 'bait',
      messageIds: [messageId],
    });

    await write(removal(first.messageId), deleted(first.messageId));
    await write(deleted(second.messageId), removal(second.messageId));

    expect(
      await query(
        'SELECT removed_by_rule AS rule FROM empirebot.message_log_message WHERE deleted_at IS NOT NULL',
      ),
    ).toEqual([{ rule: 'bait' }, { rule: 'bait' }]);
  });

  it('writes nothing for the edit or the deletion of a message it does not hold', async () => {
    const unknown = created();

    await write(edited(unknown, 'second'), deleted(unknown.messageId));

    expect(await count('message_log_message')).toBe(0);
    expect(await count('message_log_version')).toBe(0);
  });

  it.each<[string, () => Promise<unknown>, Partial<Created>]>([
    ['the module is off', () => query('UPDATE empirebot.guild_module SET enabled = false'), {}],
    ['no policy address is set', () => settings(HERE, { ignoredChannelIds: [] }), {}],
    ['the settings are of a version it does not know', () => settings(HERE, RECORDING, 2), {}],
    ['the channel is ignored', async () => undefined, { channelId: IGNORED }],
    ['the category is ignored', () => settings(HERE, { ...RECORDING, ignoredChannelIds: [CATEGORY] }), {}],
    ['the parent of the thread is ignored', async () => undefined, { threadParentId: IGNORED }],
    ['it is the notice channel', async () => undefined, { channelId: NOTICES }],
    ['it was posted before the log was set up', async () => undefined, { postedAt: Date.parse('2019-12-31') }],
  ])('stores no message while %s', async (_, arrange, fields) => {
    await arrange();

    await write(created(fields));

    expect(await count('message_log_message')).toBe(0);
  });

  it.each<[string, string]>([
    ['turned on', 'guild_module'],
    ['set up', 'guild_setting'],
  ])('stores nothing posted before the log was last %s', async (_, table) => {
    await query(`UPDATE empirebot.${table} SET updated_at = now()`);
    const before = created({ postedAt: Date.now() - 60_000 });
    const after = created({ postedAt: Date.now() + 1000 });

    await write(before, after);

    expect(await query('SELECT message_id AS id FROM empirebot.message_log_message')).toEqual([{ id: after.messageId }]);
  });

  it('keeps no new text of a channel that became ignored, its category as the mirror holds it', async () => {
    const message = created();
    await write(message);
    await query(
      `INSERT INTO empirebot.guild_channel (guild_id, channel_id, parent_id, type, position, name, hidden, overwrites)
       VALUES ($1, $2, $3, 0, 0, 'c', false, '[]')`,
      [HERE, CHANNEL, CATEGORY],
    );
    await settings(HERE, { ...RECORDING, ignoredChannelIds: [CATEGORY] });

    await write(edited(message, 'second'));

    expect(await query('SELECT content FROM empirebot.message_log_message')).toEqual([{ content: 'first' }]);
  });
});

describe('a deletion the member asked for', () => {
  it('removes their messages of the server, and nothing posted before it comes back', async () => {
    const old = created();
    const other = created({ authorId: ANOTHER });
    const elsewhere = created({ guildId: THERE });
    await write(old, edited(old, 'second'), other, elsewhere);

    await eraseMember();
    // Still queued, delivered again, or posted a few seconds before or after.
    const before = created({ postedAt: Date.now() - 5000 });
    const after = created({ postedAt: Date.now() + 5000 });
    await write(old, edited(old, 'third'), before, after);

    const rows = await query('SELECT guild_id AS guild, message_id AS id FROM empirebot.message_log_message');
    expect(rows.map(({ id }) => id).sort()).toEqual(
      [other.messageId, elsewhere.messageId, after.messageId].sort(),
    );
    expect(await count('message_log_version')).toBe(0);
  });

  it('is waited for by a write that began while it was being confirmed', async () => {
    const owner = await database.pool('postgres').connect();
    try {
      await owner.query('BEGIN');
      await owner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`privacy:${HERE}:${MEMBER}`]);
      const writing = write(created({ postedAt: Date.now() - 1000 }));
      const waits = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'";
      await vi.waitFor(async () => expect(await query(waits)).toHaveLength(1), 4000);
      await owner.query('INSERT INTO empirebot.deletion_tombstone (guild_id, user_id) VALUES ($1, $2)', [HERE, MEMBER]);
      await owner.query('COMMIT');
      await writing;
    } finally {
      owner.release();
    }

    expect(await count('message_log_message')).toBe(0);
  });
});

describe('the purge', () => {
  const NOW = Date.parse('2026-06-01T12:00:00Z');
  const purge = (overrides: Partial<DataServiceOptions> = {}) => service({ now: () => new Date(NOW), ...overrides });

  it('counts the retention from when the message was posted, however late it was edited', async () => {
    const past = created({ postedAt: NOW - 7 * DAY });
    const kept = created({ postedAt: NOW - 7 * DAY + 1000 });
    await write(past, edited(past, 'second', NOW), kept);

    await purge().purge();

    expect(await query('SELECT message_id AS id FROM empirebot.message_log_message')).toEqual([{ id: kept.messageId }]);
    expect(await count('message_log_version')).toBe(0);
  });

  it('removes the channels now ignored and the members gone longer than the grace, and only those', async () => {
    const at = NOW - DAY;
    const ignored = created({ postedAt: at, channelId: id(503) });
    const thread = created({ postedAt: at, channelId: id(504), threadParentId: id(503) });
    const inCategory = created({ postedAt: at, channelId: id(505) });
    const inThreadOfCategory = created({ postedAt: at, channelId: id(506), threadParentId: id(505) });
    const notices = created({ postedAt: at, channelId: id(507) });
    const largest = created({ postedAt: at, channelId: LARGEST });
    const gone = created({ postedAt: at, authorId: ANOTHER });
    const kept = created({ postedAt: at });
    const elsewhere = created({ postedAt: at, guildId: THERE, authorId: ANOTHER, channelId: id(503) });
    await write(ignored, thread, inCategory, inThreadOfCategory, notices, largest, gone, kept, elsewhere);
    await query(
      `INSERT INTO empirebot.guild_channel (guild_id, channel_id, parent_id, type, position, name, hidden, overwrites)
       VALUES ($1, $3, $2, 0, 0, 'c', false, '[]')`,
      [HERE, CATEGORY, id(505)],
    );
    // What the database cannot hold as an id names nothing, and stops nothing.
    const ignoredChannelIds = [id(503), CATEGORY, LARGEST, TOO_LARGE, '99999999999999999999', 'none', ''];
    await settings(HERE, { ...RECORDING, ignoredChannelIds, noticeChannelId: id(507) });
    await query('INSERT INTO empirebot.member (guild_id, user_id, left_at) VALUES ($1, $2, $3)', [
      HERE,
      ANOTHER,
      new Date(NOW - 31 * DAY),
    ]);

    await purge().purge();

    const rows = await query('SELECT message_id AS id FROM empirebot.message_log_message ORDER BY message_id');
    expect(rows.map(({ id }) => id)).toEqual([kept.messageId, elsewhere.messageId].sort());
    expect(await count('member')).toBe(0);
  });

  it('removes nothing by the list of a settings version it does not know', async () => {
    const message = created({ postedAt: NOW - DAY, channelId: id(503) });
    await write(message);
    await settings(HERE, { ...RECORDING, ignoredChannelIds: [id(503)] }, 2);

    await purge().purge();

    expect(await count('message_log_message')).toBe(1);
  });

  // The statements the hooks send, taken from them, and what the database would do with each.
  async function plansOf(run: (db: DataClient) => Promise<unknown>, part = (sql: string) => sql) {
    const sent: [string, unknown[]][] = [];
    await run({
      query: async (sql: string, values: unknown[] = []) => {
        sent.push([sql, values]);
        return { rows: [], rowCount: 0 };
      },
    } as unknown as DataClient);
    const client = await database.pool('postgres').connect();
    try {
      await client.query('BEGIN');
      // A table of a few rows would be scanned whatever its indexes are.
      await client.query('SET LOCAL enable_seqscan = off');
      const plans: PlanNode[] = [];
      for (const [sql, values] of sent) {
        const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${part(sql)}`, values);
        plans.push((rows[0] as { 'QUERY PLAN': [{ Plan: PlanNode }] })['QUERY PLAN'][0].Plan);
      }
      return plans;
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

  it('reads no message of a server that lists no channel', async () => {
    await write(created(), created(), created());
    await settings(HERE, { ...RECORDING, ignoredChannelIds: [], noticeChannelId: null });
    await settings(THERE, { ...RECORDING, ignoredChannelIds: [], noticeChannelId: null });

    // What each delete looks for, without the delete around it.
    const found = (sql: string) => sql.slice(sql.indexOf(' IN (') + ' IN ('.length, sql.lastIndexOf(')'));
    const [, , ofIgnored] = await plansOf((db) => purgeMessageLog(db, new Date()), found);
    if (!ofIgnored) throw new Error('no third statement');

    const reads = nodesOf(ofIgnored).filter((node) => node['Relation Name'] === 'message_log_message');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((node) => (node['Actual Loops'] ?? 0) > 0)).toEqual([]);
  });

  it('reads a page of an export in the order of an index, without sorting', async () => {
    const [plan] = await plansOf((db) => exportMessageLog(db, { guildId: HERE, userId: MEMBER }).next());
    if (!plan) throw new Error('no statement');

    const nodes = nodesOf(plan);
    expect(nodes.map((node) => node['Node Type'])).not.toContain('Sort');
    expect(nodes.map((node) => node['Index Name'])).toContain('message_log_message_author_idx');
  });

  it('commits a backlog batch by batch, stops between them when asked, and purges the core last', async () => {
    await query(
      `INSERT INTO empirebot.message_log_message
         (guild_id, message_id, channel_id, author_id, content, attachments, stickers, forwarded, posted_at)
       SELECT $1, n, $2, $3, 'x', 0, 0, false, $4 FROM generate_series(1, 2500) n`,
      [HERE, CHANNEL, MEMBER, new Date(NOW - 8 * DAY)],
    );
    await query('INSERT INTO empirebot.member (guild_id, user_id, left_at) VALUES ($1, $2, $3)', [
      HERE,
      ANOTHER,
      new Date(NOW - 31 * DAY),
    ]);
    const stop = new AbortController();
    // Asked to stop while the first batch is being removed.
    const stopping = manifests.map((manifest) =>
      manifest.id === 'message-log'
        ? {
            ...manifest,
            data: {
              ...messageLogData,
              purge: async (...args: Parameters<typeof messageLogData.purge>) => {
                stop.abort();
                return messageLogData.purge(...args);
              },
            },
          }
        : manifest,
    );

    await expect(purge({ manifests: stopping }).purge(stop.signal)).rejects.toThrow();
    expect(await count('message_log_message')).toBe(1500);
    expect(await count('member')).toBe(1);

    await purge().purge();
    expect(await count('message_log_message')).toBe(0);
    expect(await count('member')).toBe(0);
  });
});

describe('a restored database', () => {
  it('loses what is past its age on apply, and no member or server it wrongly holds as gone', async () => {
    const past = created({ postedAt: Date.now() - 8 * DAY });
    const kept = created({ authorId: ANOTHER });
    await write(kept);
    await query(
      `INSERT INTO empirebot.message_log_message
         (guild_id, message_id, channel_id, author_id, content, attachments, stickers, forwarded, posted_at)
       VALUES ($1, $2, $3, $4, 'old', 0, 0, false, $5)`,
      [HERE, past.messageId, CHANNEL, MEMBER, new Date(past.postedAt)],
    );
    // As a backup made before they came back holds them, longer than the grace ago by now.
    await query(
      `INSERT INTO empirebot.member (guild_id, user_id, left_at) VALUES ($1, $2, now() - interval '31 days')`,
      [HERE, ANOTHER],
    );
    await query('ALTER TABLE empirebot.guild DISABLE TRIGGER set_departure_dates');
    try {
      await query(
        `UPDATE empirebot.guild SET left_at = now() - interval '31 days', purge_after = now() - interval '1 day'
          WHERE id = $1`,
        [HERE],
      );
    } finally {
      await query('ALTER TABLE empirebot.guild ENABLE TRIGGER set_departure_dates');
    }
    const folder = mkdtempSync(path.join(tmpdir(), 'restore-'));
    const file = path.join(folder, 'tombstones.json');
    writeFileSync(file, '{"version":1,"tombstones":[]}');

    try {
      await runTombstones(service(), { command: 'apply', file }, { retentionDays: 45, now: async () => new Date() });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }

    expect(await query('SELECT message_id AS id FROM empirebot.message_log_message')).toEqual([{ id: kept.messageId }]);
    expect(await count('guild', `id = ${HERE}`)).toBe(1);
    expect(await count('member')).toBe(1);
  });
});

describe('the data of a member and of a server', () => {
  it('exports their own messages only, with the earlier texts, past one page', async () => {
    const first = created({ content: 'mine' });
    await write(first, edited(first, 'mine, edited'), created({ authorId: ANOTHER, content: 'not mine' }));
    await write(created({ guildId: THERE, content: 'not mine either' }));
    await query(
      `INSERT INTO empirebot.message_log_message
         (guild_id, message_id, channel_id, author_id, content, attachments, stickers, forwarded, posted_at)
       SELECT $1, n, $2, $3, 'page', 0, 0, false, now() FROM generate_series(1, 600) n`,
      [HERE, CHANNEL, MEMBER],
    );
    await query('INSERT INTO empirebot.automod_state (guild_id, ban_saved_by, ban_saved_at) VALUES ($1, $2, now())', [
      HERE,
      MEMBER,
    ]);

    const outcome = await service().export({ guildId: HERE, userId: MEMBER }, 8 * 1024 * 1024);

    if (!outcome.ok) throw new Error('refused');
    const content = (await collect(outcome.files)).map((file) => file.content).join('');
    expect(content.match(/"messageId"/g)).toHaveLength(601);
    expect(content).toContain('"earlierTexts":[{"content":"mine"');
    expect(content).toContain('banActionYouSaved');
    expect(content).not.toContain('not mine');
  });

  it('reads a page of the log only when the files before it are taken', async () => {
    await query(
      `INSERT INTO empirebot.message_log_message
         (guild_id, message_id, channel_id, author_id, content, attachments, stickers, forwarded, posted_at)
       SELECT $1, n, $2, $3, repeat('x', 500), 0, 0, false, now() FROM generate_series(1, 1000) n`,
      [HERE, CHANNEL, MEMBER],
    );
    let pages = 0;
    const counted = manifests.map((manifest) =>
      manifest.id === 'message-log'
        ? {
            ...manifest,
            data: {
              ...messageLogData,
              async *export(...args: Parameters<typeof messageLogData.export>) {
                for await (const page of messageLogData.export(...args) as AsyncIterable<ExportSection>) {
                  pages += 1;
                  yield page;
                }
              },
            },
          }
        : manifest,
    );

    const outcome = await service({ manifests: counted }).export({ guildId: HERE, userId: MEMBER }, 16 * 1024);
    if (!outcome.ok) throw new Error('refused');
    const files: string[] = [];
    let atFirst = -1;
    for await (const { content } of outcome.files) {
      if (files.length === 0) atFirst = pages;
      files.push(content);
    }

    expect(atFirst).toBeLessThanOrEqual(1);
    expect(pages).toBe(10);
    expect(files.join('').match(/"messageId"/g)).toHaveLength(1000);
  });

  it('forgets who saved the ban action on erase', async () => {
    await query('INSERT INTO empirebot.automod_state (guild_id, ban_saved_by) VALUES ($1, $2)', [HERE, MEMBER]);

    await eraseMember();

    expect(await query('SELECT ban_saved_by FROM empirebot.automod_state')).toEqual([{ ban_saved_by: null }]);
  });

  it('removes all three tables of a server the bot was removed from, and nothing of another', async () => {
    const here = created();
    await write(here, edited(here, 'second'), created({ guildId: THERE }));
    for (const guildId of [HERE, THERE]) {
      await query('INSERT INTO empirebot.automod_state (guild_id) VALUES ($1)', [guildId]);
    }
    // The database dates a departure itself: its trigger is off while the test puts the dates in the past.
    await query('ALTER TABLE empirebot.guild DISABLE TRIGGER set_departure_dates');
    try {
      await query(
        `UPDATE empirebot.guild SET left_at = now() - interval '31 days', purge_after = now() - interval '1 day'
          WHERE id = $1`,
        [HERE],
      );
    } finally {
      await query('ALTER TABLE empirebot.guild ENABLE TRIGGER set_departure_dates');
    }

    await service().purge();

    expect(await count('guild', `id = ${HERE}`)).toBe(0);
    expect(await count('message_log_version')).toBe(0);
    expect(await count('automod_state')).toBe(1);
    expect(await count('message_log_message', `guild_id = ${HERE}`)).toBe(0);
  });
});

/** The pipeline with the record stage of the log on a real database. */
const pipelineOf = () =>
  createMessagePipeline({
    modules: [
      {
        manifest: { id: 'message-log', intents: ['GuildMessages', 'MessageContent'], data: messageLogData },
        bot: {
          moduleId: 'message-log',
          messages: {
            stage: 'record',
            record: async (events) => {
              await writeMessageLog(database.pool('empirebot_bot'), events);
            },
          },
        },
      },
    ],
    isModuleEnabled: async () => true,
    isAllowedGuild: () => true,
    channelPlace: () => ({ threadParentId: null, categoryId: null, privateThread: false }),
    messageContent: true,
    logger: silentLogger(lines),
  });

const post = (pipeline: ReturnType<typeof pipelineOf>, guildId: string, messageId: string, content: string) =>
  pipeline.dispatch('MESSAGE_CREATE', {
    guild_id: guildId,
    channel_id: CHANNEL,
    id: messageId,
    type: 0,
    author: { id: MEMBER },
    content,
    timestamp: new Date().toISOString(),
    attachments: [],
  });

describe('the text of a member', () => {
  it('is stored though others in the batch cannot be, and reaches no log, audit row, notice or job', async () => {
    const pipeline = pipelineOf();
    const send = (guildId: string, messageId: string, content: string) => post(pipeline, guildId, messageId, content);
    const first = idAt(Date.now());

    // A NUL and half of a pair, and a server the mirror does not hold.
    send(HERE, first, `${MARKED} \u0000 \uD800`);
    send(id(3), idAt(Date.now()), MARKED);
    send(THERE, idAt(Date.now()), `${MARKED} there`);
    await pipeline.idle();
    pipeline.dispatch('MESSAGE_UPDATE', {
      guild_id: HERE,
      channel_id: CHANNEL,
      id: first,
      content: `${MARKED} edited`,
      edited_timestamp: new Date().toISOString(),
    });
    pipeline.dispatch('MESSAGE_DELETE', { guild_id: HERE, channel_id: CHANNEL, id: first });
    await pipeline.idle();
    // An insert the database refuses, its error quoting the row: the log of the database names the constraint alone.
    await query(
      `ALTER TABLE empirebot.message_log_message
         ADD CONSTRAINT refuse_the_marked_text CHECK (content NOT LIKE '%${MARKED}%') NOT VALID`,
    );
    try {
      send(HERE, idAt(Date.now()), MARKED);
      await pipeline.idle();
    } finally {
      await query('ALTER TABLE empirebot.message_log_message DROP CONSTRAINT refuse_the_marked_text');
    }

    const stored = await query('SELECT guild_id AS guild, content FROM empirebot.message_log_message ORDER BY 1');
    expect(stored).toEqual([
      { guild: HERE, content: `${MARKED} edited` },
      { guild: THERE, content: `${MARKED} there` },
    ]);
    expect(await query('SELECT content FROM empirebot.message_log_version')).toEqual([
      { content: `${MARKED} \uFFFD \uFFFD` },
    ]);

    await eraseMember();
    await service().purge();
    await pipeline.stop();

    expect(lines.join('')).toContain('record_failed');
    expect(lines.join('')).not.toContain(MARKED);
    for (const table of ['empirebot.audit_event', 'empirebot.change_notice', 'empirebot_jobs.job']) {
      expect(await query(`SELECT 1 FROM ${table} t WHERE to_jsonb(t)::text LIKE '%${MARKED}%'`)).toEqual([]);
    }
  });
});

// One writer serves every server: what one of them holds must not stop it.
describe('the limits of the writer', () => {
  it('runs with 5 s on a lock and 10 s on a statement', async () => {
    await query(`CREATE FUNCTION public.tell_limits() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'limits % %', current_setting('lock_timeout'), current_setting('statement_timeout'); END $$`);
    await query(`CREATE TRIGGER tell_limits BEFORE INSERT ON empirebot.message_log_message
      FOR EACH ROW EXECUTE FUNCTION public.tell_limits()`);
    try {
      await expect(write(created())).rejects.toThrow('limits 5s 10s');
    } finally {
      await query('DROP TRIGGER tell_limits ON empirebot.message_log_message');
      await query('DROP FUNCTION public.tell_limits()');
    }
  });

  // Waits out the lock limit twice, on the database's own clock: in the batch, and again row by row.
  it('drops and counts a message whose member is held, and stores another server\'s', { timeout: 30_000 }, async () => {
    const pipeline = pipelineOf();
    const owner = await database.pool('postgres').connect();
    try {
      await owner.query('BEGIN');
      await owner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`privacy:${HERE}:${MEMBER}`]);
      post(pipeline, HERE, idAt(Date.now()), 'held');
      post(pipeline, THERE, idAt(Date.now()), 'free');
      await pipeline.idle();
    } finally {
      await owner.query('ROLLBACK');
      owner.release();
    }
    await pipeline.stop();

    expect(await query('SELECT guild_id AS guild, content FROM empirebot.message_log_message')).toEqual([
      { guild: THERE, content: 'free' },
    ]);
    const dropped = lines.filter((line) => line.includes('record_failed'));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain(`"guildId":"${HERE}"`);
  });
});

describe('the guards of the database', () => {
  it.each(['message_log_message', 'message_log_version', 'automod_state'])('refuses web on %s', async (table) => {
    await expect(database.pool('empirebot_web').query(`SELECT 1 FROM empirebot.${table}`)).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('keeps messages for the days the host set, and the bot refuses a tombstone period no longer than that', async () => {
    await runMigrate(database, {
      series: [sharedMigrations, sampleMigrations],
      manifests: [...manifests],
      messageLogRetentionDays: 30,
    });
    const bot = database.pool('empirebot_bot');

    await expect(checkTombstonePeriod(bot, 30)).rejects.toThrow(ConfigError);
    await expect(checkTombstonePeriod(bot, 31)).resolves.toBeUndefined();
  });
});
