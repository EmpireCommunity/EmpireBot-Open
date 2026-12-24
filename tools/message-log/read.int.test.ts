// Who reads the message log and what reaches the notice channel, on a real PostgreSQL with the rights of bot. Discord is
// replaced by what it would answer. It lives here because it joins the core, the domain service and the database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installedManifests } from '../../apps/bot/src/modules.js';
import type { ChannelOverwrite, RecordedEvent, ServerView } from '../../packages/contracts/src/index.js';
import { VIEW_AND_SPEAK_PERMISSIONS } from '../../packages/core/src/authorization/permissions.js';
import { coreManifest } from '../../packages/core/src/manifest.js';
import { createConfigurationService } from '../../packages/core/src/services/configuration.js';
import {
  createTestDatabase,
  runMigrate,
  silentLogger,
  type TestDatabase,
} from '../../packages/core/src/testkit/database.testkit.js';
import { sharedMigrations } from '../../packages/db/src/index.js';
import { sampleMigrations } from '../../packages/db/src/sample.js';
import { createMessageLogService, type MessageLogService } from '../../packages/domain/src/message-log/service.js';

const id = (end: number) => String(1_300_000_000_000_000_000n + BigInt(end));
const GUILD = id(1);
const OWNER = id(90);
const AUTHOR = id(10);
const STAFF = id(20);
const STAFF_ROLE = id(800);
const ADMIN_ROLE = id(801);
const OPEN = id(500);
const OTHER = id(501);
const VOICE = id(502);
const NOTICES = id(503);
const CATEGORY = id(600);
const THREAD = id(700);
const ELSEWHERE = id(999);
const POLICY = 'https://example.org/privacy';
const MARKED = 'qx7-marked-text';

const { ViewChannel, SendMessages, ReadMessageHistory, Connect } = VIEW_AND_SPEAK_PERMISSIONS;
const EVERYONE = ViewChannel | SendMessages | ReadMessageHistory | Connect;

const deny = (subject: string, bits: bigint, type: ChannelOverwrite['type'] = 'role'): ChannelOverwrite => ({
  id: subject,
  type,
  allow: '0',
  deny: String(bits),
});

const channel = (channelId: string, type = 0, overwrites: ChannelOverwrite[] = []) => ({
  channelId,
  type,
  categoryId: CATEGORY,
  overwrites,
});

const serverView = (changed: ReturnType<typeof channel>[] = [], gone: string[] = []): ServerView => ({
  ownerId: OWNER,
  roles: [
    { roleId: GUILD, permissions: String(EVERYONE) },
    { roleId: STAFF_ROLE, permissions: '0' },
    { roleId: ADMIN_ROLE, permissions: String(1n << 3n) },
  ],
  channels: [channel(OPEN), channel(OTHER), channel(VOICE, 2), channel(NOTICES)]
    .map((one) => changed.find(({ channelId }) => channelId === one.channelId) ?? one)
    .filter(({ channelId }) => !gone.includes(channelId)),
});

let database: TestDatabase;
let server = serverView();
let threads = new Set([THREAD]);
let service: MessageLogService;
let discordReads = 0;
let postRefused = false;
const lines: string[] = [];
const posted: { guildId: string; channelId: string; lines: readonly { key: string; params?: object }[] }[] = [];
const tell = vi.fn<(guildId: string, line: object) => Promise<boolean>>(async () => true);
const manifests = [coreManifest, ...installedManifests];

async function query(sql: string, values: unknown[] = []) {
  const { rows } = await database.pool('postgres').query(sql, values);
  return rows as Record<string, unknown>[];
}

const staffOf = (userId = STAFF, actorRoleIds = [STAFF_ROLE]) => ({
  channelId: OPEN,
  actor: { kind: 'member' as const, userId },
  interaction: { actorRoleIds },
});
const asStaff = (userId?: string, roleIds?: string[]) => ({ guildId: GUILD, staff: staffOf(userId, roleIds) });

let sequence = 0;
const idAt = (at: number) => String(((BigInt(at) - 1_420_070_400_000n) << 22n) + BigInt((sequence += 1)));

// A moment ahead: the log was set up just now, on the database's clock.
const created = (channelId = OPEN, parent: string | null = null, content = MARKED) => {
  const postedAt = Date.now() + 2000;
  return {
    kind: 'created' as const,
    guildId: GUILD,
    messageId: idAt(postedAt),
    channelId,
    threadParentId: parent,
    categoryId: CATEGORY,
    authorId: AUTHOR,
    postedAt,
    content,
    attachments: 0,
    stickers: 0,
    forwarded: false,
  };
};
const deletion = (channelId: string, messageIds: string[], bulk = false): RecordedEvent => ({
  kind: 'deleted',
  guildId: GUILD,
  channelId,
  messageIds,
  bulk,
});

/** A message posted and deleted there. */
async function removed(channelId = OPEN, parent: string | null = null) {
  const message = created(channelId, parent);
  await service.record([message, deletion(channelId, [message.messageId])]);
  return message.messageId;
}

async function configure(change: Parameters<MessageLogService['configure']>[0]['change'], as = asStaff()) {
  const view = await service.settings(as);
  if (!view.ok) throw new Error(view.reasonKey);
  return service.configure({ ...as, revision: view.revision, change });
}

const settings = async () => {
  const view = await service.settings(asStaff());
  if (!view.ok) throw new Error(view.reasonKey);
  return view.settings;
};

const show = (messageId: string, userId?: string, roleIds?: string[]) =>
  service.show({ ...asStaff(userId, roleIds), messageId });
const list = (filter: { userId?: string; channelId?: string } = {}) =>
  service.list({ ...asStaff(), ...filter, page: 1 });
const reads = () =>
  query(`SELECT target_kind AS kind, target_id AS target, outcome, reason, detail FROM empirebot.audit_event
          WHERE action = 'message-log.read' ORDER BY id`);

beforeAll(async () => {
  database = await createTestDatabase();
  await runMigrate(database, { series: [sharedMigrations, sampleMigrations], manifests });
});
afterAll(() => database.drop());

beforeEach(async () => {
  service?.stop();
  for (const table of ['message_log_message', 'guild_setting', 'guild_module', 'audit_event', 'change_notice', 'guild']) {
    await query(`DELETE FROM empirebot.${table}`);
  }
  await query(`INSERT INTO empirebot.guild (id, name, owner_id) VALUES ($1, 'g', $2)`, [GUILD, OWNER]);
  await query(
    `INSERT INTO empirebot.guild_module (guild_id, module_id, enabled, updated_at)
     VALUES ($1, 'message-log', true, '2020-01-01')`,
    [GUILD],
  );
  server = serverView();
  threads = new Set([THREAD]);
  lines.length = 0;
  posted.length = 0;
  postRefused = false;
  tell.mockClear();
  const pool = database.pool('empirebot_bot');
  const authorize = async () => ({ allowed: true as const });
  const logger = silentLogger(lines);
  service = createMessageLogService({
    pool,
    authorize,
    configuration: createConfigurationService({ pool, authorize, manifests, logger }),
    view: {
      view: async () => {
        discordReads += 1;
        return server;
      },
      threadExists: async (_guild, threadId) => threads.has(threadId),
    },
    alerts: { tell },
    post: async (guildId, channelId, sent) => {
      if (postRefused) throw new Error('Missing Permissions');
      posted.push({ guildId, channelId, lines: sent });
    },
    messageContent: true,
    logger,
  });
  await configure({ privacyPolicyUrl: POLICY });
});

describe('the settings', () => {
  it('saved by the service make the writer record', async () => {
    await service.record([created()]);

    expect(await query('SELECT content FROM empirebot.message_log_message')).toEqual([{ content: MARKED }]);
  });

  it('keep what is queued when a save records nothing new, and not when it does', async () => {
    const queued = { ...created(), postedAt: Date.now() };
    queued.messageId = idAt(queued.postedAt);
    await configure({ ignoredChannelIds: [OTHER] });
    await service.record([queued]);
    expect(await query('SELECT 1 FROM empirebot.message_log_message')).toHaveLength(1);

    // Posted while the channel was ignored: it is recorded from the save on.
    const before = { ...created(OTHER), postedAt: Date.now() };
    before.messageId = idAt(before.postedAt);
    await configure({ ignoredChannelIds: [] });
    await service.record([before]);

    expect(await query('SELECT 1 FROM empirebot.message_log_message')).toHaveLength(1);
  });

  it('take no notice channel of elsewhere, and keep ignoring a channel hidden from the bot', async () => {
    expect(await configure({ noticeChannelId: ELSEWHERE })).toEqual({ ok: false, reasonKey: 'errors.invalid_input' });
    await configure({ ignoredChannelIds: [OTHER, id(555)] });
    await query(
      `INSERT INTO empirebot.guild_channel (guild_id, channel_id, type, position, name, hidden, overwrites)
       VALUES ($1, $2, 0, 0, NULL, true, '[]')`,
      [GUILD, OTHER],
    );
    server = serverView([], [OTHER]);

    // A menu that cannot show it sends it unchosen; the deleted one goes.
    await configure({ ignoredChannelIds: [VOICE] });

    expect((await settings()).ignoredChannelIds).toEqual([VOICE, OTHER]);
    await query('DELETE FROM empirebot.guild_channel');
  });

  it('keep ignoring a channel the one who saves cannot read, until someone who can takes it off', async () => {
    await configure({ ignoredChannelIds: [OTHER] });
    server = serverView([channel(OTHER, 0, [deny(STAFF, ViewChannel, 'member')])]);

    await configure({ ignoredChannelIds: [VOICE] });
    expect((await settings()).ignoredChannelIds).toEqual([VOICE, OTHER]);

    await configure({ ignoredChannelIds: [VOICE] }, asStaff(OWNER, []));
    expect((await settings()).ignoredChannelIds).toEqual([VOICE]);
  });

  it.each(['http://example.org', 'example.org', 'https://a b'])('refuse %s as the policy address', async (url) => {
    expect((await configure({ privacyPolicyUrl: url })).ok).toBe(false);
  });
});

describe('a reader', () => {
  it('reads a deleted message where they may, and the read is audited without its text', async () => {
    const messageId = await removed();

    const shown = await show(messageId);
    const listed = await list({ userId: AUTHOR });

    expect(shown).toMatchObject({ ok: true, message: { content: MARKED, authorId: AUTHOR, channelId: OPEN } });
    expect(listed).toMatchObject({ ok: true, total: 1 });
    expect(JSON.stringify(listed)).not.toContain(MARKED);
    expect(await reads()).toEqual([
      { kind: 'message', target: messageId, outcome: 'success', reason: null, detail: {} },
      { kind: 'member', target: AUTHOR, outcome: 'success', reason: null, detail: {} },
    ]);
  });

  it('is never shown a message neither edited nor deleted', async () => {
    const message = created();
    await service.record([message]);

    expect((await show(message.messageId)).ok).toBe(false);
    expect(await list()).toMatchObject({ total: 0 });
  });

  it.each<[string, string, () => ServerView]>([
    ['an overwrite of theirs denies the channel', OPEN, () => serverView([channel(OPEN, 0, [deny(STAFF, ViewChannel, 'member')])])],
    ['the channel was made private since', OPEN, () => serverView([channel(OPEN, 0, [deny(GUILD, ViewChannel)])])],
    ['they cannot read its history', OPEN, () => serverView([channel(OPEN, 0, [deny(STAFF_ROLE, ReadMessageHistory)])])],
    ['they cannot connect to the voice channel', VOICE, () => serverView([channel(VOICE, 2, [deny(GUILD, Connect)])])],
    ['the channel is deleted or hidden from the bot', OPEN, () => serverView([], [OPEN])],
  ])('sees nothing when %s', async (_, channelId, view) => {
    const messageId = await removed(channelId);
    await removed(OTHER);
    server = view();

    expect(await show(messageId)).toEqual({ ok: false, reasonKey: 'message-log.errors.not_found' });
    // The rows, the pages and the total hold only what they may read.
    expect(await list()).toMatchObject({ total: 1, messages: [{ channelId: OTHER }] });
    expect(await list({ channelId })).toMatchObject({ ok: true, total: 0, messages: [] });
    expect((await reads()).map(({ outcome }) => outcome)).toEqual(['denied', 'success', 'denied']);
  });

  it('reads what is gone only as the owner or an administrator', async () => {
    const messageId = await removed();
    server = serverView([], [OPEN]);

    expect((await show(messageId, OWNER, [])).ok).toBe(true);
    expect((await show(messageId, STAFF, [ADMIN_ROLE])).ok).toBe(true);
    expect((await show(messageId)).ok).toBe(false);
  });

  it('reads a thread as its channel, and not once the thread is gone', async () => {
    const messageId = await removed(THREAD, OPEN);
    expect((await show(messageId)).ok).toBe(true);
    expect(await list({ channelId: OPEN })).toMatchObject({ total: 1 });

    threads = new Set();

    expect((await show(messageId)).ok).toBe(false);
    expect(await list()).toMatchObject({ total: 0 });
    expect((await show(messageId, OWNER, [])).ok).toBe(true);
  });

  it('is refused a channel ignored since, and one past its retention', async () => {
    const ignored = await removed(OTHER);
    const past = idAt(Date.now() - 8 * 86_400_000);
    await query(
      `INSERT INTO empirebot.message_log_message
         (guild_id, message_id, channel_id, author_id, content, attachments, stickers, forwarded, posted_at, deleted_at)
       VALUES ($1, $2, $3, $4, 'old', 0, 0, false, now() - interval '8 days', now())`,
      [GUILD, past, OPEN, AUTHOR],
    );

    await configure({ ignoredChannelIds: [OTHER] });

    expect((await show(ignored, OWNER, [])).ok).toBe(false);
    expect((await show(past, OWNER, [])).ok).toBe(false);
    expect(await list()).toMatchObject({ total: 0 });
  });

  it('is recorded as refused only for what they may not read, not for what there is nothing of', async () => {
    await removed(OTHER);
    await configure({ ignoredChannelIds: [OTHER] });

    await list({ channelId: OTHER });
    await list({ channelId: THREAD });
    await list({ channelId: OPEN });

    expect((await reads()).map(({ outcome }) => outcome)).toEqual(['success', 'success', 'success']);
  });

  it('is refused past 30 reads in 10 minutes, also in parallel, and staff are told once', async () => {
    const messageId = await removed();

    const outcomes = await Promise.all(Array.from({ length: 33 }, () => show(messageId)));

    expect(outcomes.filter(({ ok }) => ok)).toHaveLength(30);
    expect(outcomes.find(({ ok }) => !ok)).toEqual({ ok: false, reasonKey: 'message-log.errors.limit' });
    expect(await list()).toEqual({ ok: false, reasonKey: 'message-log.errors.limit' });
    // Nor does the refusal tell whether a message is there.
    expect(await show(idAt(Date.now()))).toEqual({ ok: false, reasonKey: 'message-log.errors.limit' });
    // One past the limit costs Discord nothing.
    discordReads = 0;
    await show(messageId);
    await list();
    expect(discordReads).toBe(0);
    expect(tell.mock.calls).toEqual([[GUILD, { key: 'message-log.alerts.limit', params: { member: STAFF } }]]);
    expect((await reads()).filter(({ reason }) => reason === 'read_limit')).toHaveLength(1);
    // Of each reader by itself.
    expect((await show(messageId, OWNER, [])).ok).toBe(true);
  });
});

describe('the notice channel', () => {
  beforeEach(async () => {
    await configure({ noticeChannelId: NOTICES });
  });

  it('is told which messages changed, with no text and no member, and counts what not everyone sees', async () => {
    server = serverView([channel(OTHER, 0, [deny(GUILD, ViewChannel)])]);
    const edited = created();
    await service.record([edited]);
    await service.record([
      { kind: 'edited', guildId: GUILD, channelId: OPEN, messageId: edited.messageId, content: 'new', editedAt: Date.now() },
    ]);
    const deleted = await removed();
    await removed(OTHER);
    const many = [created(), created()];
    await service.record([...many, deletion(OPEN, many.map(({ messageId }) => messageId), true)]);
    service.dropped(GUILD, 3);

    await service.flushNotices();
    await service.flushNotices();

    expect(posted).toEqual([
      {
        guildId: GUILD,
        channelId: NOTICES,
        lines: [
          { key: 'message-log.notice.edited', params: { channel: OPEN, message: edited.messageId } },
          { key: 'message-log.notice.deleted', params: { channel: OPEN, message: deleted } },
          { key: 'message-log.notice.hidden', params: { count: 1 } },
          { key: 'message-log.notice.bulk', params: { count: 2 } },
          { key: 'message-log.notice.lost', params: { count: 3 } },
        ],
      },
    ]);
    const elsewhere = JSON.stringify([posted, lines, await query('SELECT detail FROM empirebot.audit_event')]);
    expect(elsewhere).not.toContain(MARKED);
    expect(elsewhere).not.toContain(AUTHOR);
  });

  it('has 20 lines at most, and then a count', async () => {
    for (let index = 0; index < 23; index += 1) await removed();

    await service.flushNotices();

    expect(posted[0]?.lines).toHaveLength(21);
    expect(posted[0]?.lines.at(-1)).toEqual({ key: 'message-log.notice.more', params: { count: 3 } });
  });

  it('is reported to staff once when it cannot be posted to, and again after it worked', async () => {
    const report = [GUILD, { key: 'message-log.alerts.notices', params: { channel: NOTICES } }];
    const change = async () => {
      await removed();
      await service.flushNotices();
    };
    postRefused = true;
    tell.mockResolvedValueOnce(false);

    // Not heard the first time: told again, and then no more.
    await change();
    await change();
    await change();
    expect(tell.mock.calls).toEqual([report, report]);

    postRefused = false;
    await change();
    // Hidden from the bot, it is not in the list.
    server = serverView([], [NOTICES]);
    await change();
    await change();

    expect(tell.mock.calls).toEqual([report, report, report]);
  });

  it('gets nothing once it is gone, or the module is off', async () => {
    await removed();
    server = serverView([], [NOTICES]);
    await service.flushNotices();
    server = serverView();
    await removed();
    await query('UPDATE empirebot.guild_module SET enabled = false');
    await service.flushNotices();

    expect(posted).toEqual([]);
  });
});
