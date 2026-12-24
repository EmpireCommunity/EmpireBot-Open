import { MessageFlags } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GATE_TIMEOUT_MS } from './router.js';
import {
  autocomplete,
  button,
  cacheChannel,
  CHANNEL,
  GUILD,
  harness,
  member,
  modal,
  OTHER,
  present,
  ROLE,
  select,
  slash,
  USER,
} from './testkit/discord.testkit.js';

type Harness = ReturnType<typeof harness>;

const echo = (text: unknown = 'hi', extra: object[] = []) =>
  slash('echo', [{ type: 3, name: 'text', value: text }, ...extra]);

const isEphemeral = (body: Record<string, unknown> | undefined) => {
  const flags = (body?.['data'] as { flags?: number } | undefined)?.flags ?? (body?.['flags'] as number | undefined);
  return ((flags ?? 0) & MessageFlags.Ephemeral) !== 0;
};

const command = (test: Harness, key: string) => vi.mocked(present(test.bot.commands[key]));

afterEach(() => vi.useRealTimers());

describe('interaction pipeline', () => {
  it('runs the handler of an allowed command and asks every gate, public command included', async () => {
    const test = harness();

    await test.send(echo());

    expect(command(test, 'lab.echo')).toHaveBeenCalledOnce();
    expect(test.ports.authorize).toHaveBeenCalledWith({
      actor: { kind: 'member', userId: USER },
      guildId: GUILD,
      channelId: expect.any(String),
      command: 'lab.echo',
      public: true,
      interaction: { actorRoleIds: [ROLE] },
    });
    expect(command(test, 'lab.echo').mock.calls[0]?.[0]).toMatchObject({ requestId: '600000000000000001' });
    expect(test.ports.checkCooldown).toHaveBeenCalledWith({
      guildId: GUILD,
      userId: USER,
      command: 'lab.echo',
      seconds: 5,
      channelId: expect.any(String),
      actorRoleIds: [ROLE],
    });
    expect(test.texts()).toEqual(['done']);
    expect(isEphemeral(test.calls[0]?.body)).toBe(true);
  });

  it.each<[string, (test: Harness) => void, RegExp]>([
    ['the module is off', (t) => t.ports.isModuleEnabled.mockResolvedValue(false), /turned off/],
    [
      'authorize denies',
      (t) => t.ports.authorize.mockResolvedValue({ allowed: false, reasonKey: 'errors.denied' }),
      /permission/,
    ],
    ['on cooldown', (t) => t.ports.checkCooldown.mockResolvedValue({ allowed: false, retryAfterSeconds: 2.5 }), /3 s/],
    ['a port throws', (t) => t.ports.authorize.mockRejectedValue(new Error('down')), /ref-1/],
    ['the language cannot be read', (t) => t.ports.resolveLocale.mockRejectedValue(new Error('down')), /ref-1/],
  ])('refuses in private and runs nothing when %s', async (_, arrange, text) => {
    const test = harness();
    arrange(test);

    await test.send(echo());

    expect(test.handled()).toBe(0);
    expect(test.texts()).toEqual([expect.stringMatching(text)]);
    expect(isEphemeral(test.calls[0]?.body)).toBe(true);
  });

  // The main gate: what a protected target declares is what authorize is asked, and nothing makes it public.
  it.each<[string, Record<string, unknown>, string | undefined]>([
    ['slash command', slash('admin'), 'lab.admin'],
    ['autocomplete', autocomplete('admin', [{ type: 3, name: 'q', value: 'a', focused: true }]), 'lab.admin'],
    ['button', button('lab:v1:purge:1'), 'lab.admin'],
    ['modal', modal('lab:v1:edit:1', { body: 'x' }), undefined],
  ])('asks for the capability of a protected %s, and runs nothing without it', async (_, payload, name) => {
    const test = harness();
    test.ports.authorize.mockImplementation(async (request) =>
      request.public ? { allowed: true } : { allowed: false, reasonKey: 'errors.denied' },
    );

    await test.send(payload);

    const request = present(test.ports.authorize.mock.calls[0]?.[0]);
    expect(request).toMatchObject({ capability: 'lab.manage' });
    expect(request.command).toBe(name);
    expect(request).not.toHaveProperty('public');
    expect(test.handled()).toBe(0);
  });

  it.each<[string, string, (test: Harness) => void]>([
    ['refusal', 'interaction.refused', (t) => t.ports.isModuleEnabled.mockResolvedValue(false)],
    ['failure', 'interaction.failed', (t) => t.ports.authorize.mockRejectedValue(new Error('down'))],
  ])('says in the log which command a %s was about', async (_, event, arrange) => {
    const test = harness();
    arrange(test);

    await test.send(echo());

    expect(test.entries.find((logged) => logged.event === event)?.fields).toMatchObject({
      module: 'lab',
      command: 'lab.echo',
    });
  });

  it('refuses an interaction whose member cannot be read, without asking authorize', async () => {
    const test = harness();

    await test.send({ ...echo(), member: undefined, user: member(USER).user });

    expect(test.handled()).toBe(0);
    expect(test.ports.authorize).not.toHaveBeenCalled();
    expect(test.texts()).toEqual([expect.stringContaining('ref-1')]);
  });

  it('does not answer a blocked member at all', async () => {
    const test = harness();
    test.ports.isBlocked.mockResolvedValue(true);

    await test.send(echo());
    await test.send(autocomplete('search', [{ type: 3, name: 'q', value: 'a', focused: true }]));

    expect(test.handled()).toBe(0);
    expect(test.calls).toEqual([]);
  });

  it('refuses when the checks take too long together', async () => {
    vi.useFakeTimers();
    const test = harness();
    test.ports.authorize.mockReturnValue(new Promise(() => undefined));

    const done = test.send(echo());
    await vi.advanceTimersByTimeAsync(GATE_TIMEOUT_MS);
    await done;

    expect(test.handled()).toBe(0);
    expect(test.texts()).toEqual([expect.stringContaining('ref-1')]);
  });

  it('refuses a server outside the allow list, leaves it and asks nothing about it', async () => {
    const test = harness({ allowedGuilds: [] });

    await test.send(echo());

    expect(test.handled()).toBe(0);
    expect(test.leaveGuild).toHaveBeenCalledWith(GUILD);
    expect(test.ports.isBlocked).not.toHaveBeenCalled();
    expect(test.texts()).toHaveLength(1);
  });

  it('refuses an interaction that comes from no server', async () => {
    const test = harness();

    await test.send({ ...echo(), guild_id: undefined, member: undefined, user: member(USER).user, context: 1 });

    expect(test.handled()).toBe(0);
    expect(test.texts()).toEqual([expect.stringMatching(/inside a server/)]);
  });

  it('answers refusals in the language the port gives for the member', async () => {
    const test = harness();
    test.ports.resolveLocale.mockResolvedValue({ member: 'pt-BR', guild: 'en', gender: null });
    test.ports.isModuleEnabled.mockResolvedValue(false);

    await test.send(echo());

    expect(test.texts()).toEqual([expect.stringMatching(/desligado/)]);
  });
});

describe('input', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a string over the declared length', echo('x'.repeat(51))],
    ['a number where a string is declared', echo(5)],
    ['a missing required option', slash('echo', [])],
    ['an integer out of range', echo('hi', [{ type: 4, name: 'count', value: 6 }])],
    ['an option that is not declared', echo('hi', [{ type: 3, name: 'extra', value: 'x' }])],
    ['a select value that is too long', select('lab:v1:pick:1', ['x'.repeat(101)])],
    ['a modal field over its length', modal('lab:v1:note:1', { body: 'x'.repeat(21) })],
    ['an empty required modal field', modal('lab:v1:note:1', { body: '' })],
    ['a modal field that is not declared', modal('lab:v1:note:1', { body: 'ok', other: 'x' })],
  ])('refuses %s', async (_, payload) => {
    const test = harness();

    await test.send(payload);

    expect(test.handled()).toBe(0);
    expect(test.texts()).toEqual(['That input is not valid.']);
  });

  it('gives the handler what a modal sent', async () => {
    const test = harness();

    await test.send(modal('lab:v1:note:abc', { body: 'hello' }));

    expect(test.bot.modals['note']).toHaveBeenCalledWith(
      expect.objectContaining({ shortId: 'abc', fields: { body: 'hello' } }),
    );
  });
});

describe('custom ids are untrusted', () => {
  it.each<[string, Record<string, unknown>]>([
    ['another module', button('other:v1:press:1')],
    ['an unknown action', button('lab:v1:drop:1')],
    ['another version', button('lab:v2:press:1')],
    ['too many parts', button('lab:v1:press:1:2')],
    ['characters outside the set', button('lab:v1:press:<@1>')],
    ['the action of a modal sent as a button', button('lab:v1:note:1')],
    ['the action of a button sent as a select', select('lab:v1:press:1', ['a'])],
    ['a command that does not exist', slash('drop')],
  ])('answers safely for %s', async (_, payload) => {
    const test = harness();

    await test.send(payload);

    expect(test.handled()).toBe(0);
    expect(test.texts()).toEqual(['That action is not available.']);
    expect(test.ports.authorize).not.toHaveBeenCalled();
  });

  // A short id may be the id of a member, as in the sample module: technical logs hold no personal data.
  it.each<[string, Record<string, unknown>, string]>([
    ['an unknown id', button(`lab:v1:drop:${OTHER}`), 'interaction.unknown'],
    ['invalid input', modal(`lab:v1:note:${OTHER}`, { body: '' }), 'interaction.refused'],
  ])('logs the module and action of %s, never the short id or the whole value', async (_, payload, event) => {
    const test = harness();

    await test.send(payload);

    const entry = test.entries.find((logged) => logged.event === event);
    expect(entry?.fields).toMatchObject({ module: 'lab', action: expect.any(String) });
    expect(JSON.stringify(test.entries)).not.toContain(OTHER);
    expect(JSON.stringify(test.entries)).not.toContain('lab:v1');
  });

  it('authorizes every click for whoever clicked, with the rules of the command it names', async () => {
    const test = harness();
    test.ports.authorize.mockResolvedValue({ allowed: false, reasonKey: 'errors.denied' });

    await test.send({ ...button(`lab:v1:tap:${USER}`), member: member(OTHER) });

    expect(test.handled()).toBe(0);
    expect(test.ports.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ actor: { kind: 'member', userId: OTHER }, command: 'lab.echo' }),
    );
    // Refused before the defer: the message that holds the button is not touched.
    expect(test.calls).toHaveLength(1);
    expect(isEphemeral(test.calls[0]?.body)).toBe(true);
  });
});

describe('the target the router fills', () => {
  const OUTSIDER = '200000000000000009';
  const userOption = (name: string, value: string) => ({ type: 6, name, value });
  const resolved = (ids: string[], members: string[] = ids) => ({
    users: Object.fromEntries(ids.map((id) => [id, member(id).user])),
    members: Object.fromEntries(members.map((id) => [id, { ...member(id, []), user: undefined }])),
  });
  const withResolved = (name: string, options: object[], data: object) => {
    const payload = slash(name, options);
    return { ...payload, data: { ...payload.data, resolved: data } };
  };
  const rolesGiven = (test: Harness) => test.ports.authorize.mock.calls[0]?.[0].interaction;

  it('names the only user option, with an empty list for a member without roles', async () => {
    const test = harness();

    await test.send(withResolved('who', [userOption('who', OTHER)], resolved([OTHER])));

    expect(rolesGiven(test)).toEqual({ actorRoleIds: [ROLE], targetUserId: OTHER, targetRoleIds: [] });
  });

  it('names the target of a user command', async () => {
    const test = harness();

    await test.send({
      type: 2,
      data: { id: '1', name: 'Inspect', type: 2, target_id: OTHER, resolved: resolved([OTHER]) },
    });

    expect(rolesGiven(test)).toEqual({ actorRoleIds: [ROLE], targetUserId: OTHER, targetRoleIds: [] });
    expect(command(test, 'lab.inspect')).toHaveBeenCalledWith(expect.objectContaining({ targetId: OTHER }));
  });

  it.each<[string, Record<string, unknown>]>([
    [
      'there are two user options',
      withResolved('pair', [userOption('first', OTHER), userOption('second', USER)], resolved([OTHER, USER])),
    ],
    ['the user is not in the server', withResolved('who', [userOption('who', OUTSIDER)], resolved([OUTSIDER], []))],
    ['the option was not given', slash('who')],
  ])('leaves both fields absent when %s', async (_, payload) => {
    const test = harness();

    await test.send(payload);

    expect(rolesGiven(test)).toEqual({ actorRoleIds: [ROLE] });
  });

  it('keeps a role the library has not cached', async () => {
    const test = harness();
    (test.client.guilds as unknown as { _add(data: object): void })._add({ id: GUILD, unavailable: false, roles: [] });

    await test.send(echo());

    // The library's own view of this member has lost the role: reading it would be wrong.
    expect(test.client.guilds.cache.get(GUILD)?.members.cache.get(USER)?.roles.cache.has(ROLE)).toBe(false);
    expect(rolesGiven(test)).toEqual({ actorRoleIds: [ROLE] });
  });
});

describe('the thread the router reports', () => {
  const THREAD = '100000000000000003';
  const inThread = { ...echo(), channel: { id: THREAD, type: 11 } };
  const given = (test: Harness) => test.ports.authorize.mock.calls[0]?.[0];

  it('carries the parent of a thread', async () => {
    const test = harness();
    cacheChannel(test.client, { id: THREAD, type: 11, parent_id: CHANNEL });

    await test.send(inThread);

    expect(given(test)).toMatchObject({ channelId: THREAD });
    expect(given(test)?.interaction).toEqual({ actorRoleIds: [ROLE], threadParentId: CHANNEL });
  });

  // Without the channel nobody can say it is not a thread: channel rules then refuse.
  it('counts a channel the library does not hold as a thread with an unknown parent', async () => {
    const test = harness();

    await test.send(inThread);

    expect(given(test)?.interaction).toEqual({ actorRoleIds: [ROLE], threadParentId: null });
  });

  // A private thread the bot is not in is never cached, but its payload still names the parent.
  it.each([
    ['a thread', { type: 12, parentId: CHANNEL }, { threadParentId: CHANNEL }],
    ['a thread without a parent', { type: 12, parentId: null }, { threadParentId: null }],
    ['another channel', { type: 0, parentId: '9' }, {}],
  ])('takes from the payload what the library does not hold: %s', async (_, delivered, expected) => {
    const test = harness();

    await test.router.handle(test.build(inThread), delivered);

    expect(given(test)?.interaction).toEqual({ actorRoleIds: [ROLE], ...expected });
  });
});

describe('replies', () => {
  it('escapes member text and lets nothing be notified', async () => {
    const test = harness();
    command(test, 'lab.echo').mockImplementation(async (context) => {
      await context.reply({ key: 'lab.said', params: { text: String(context.options['text']) }, public: true });
    });

    await test.send(echo('@everyone **x** [a](https://example.com)'));

    const data = test.calls[0]?.body?.['data'] as { content: string; allowed_mentions: unknown };
    expect(data.allowed_mentions).toEqual({ parse: [], replied_user: false });
    expect(data.content).toContain('\\*\\*x\\*\\*');
    expect(data.content).toContain('\\[a](');
  });

  // Every one of them, and the other forms that change how a line reads.
  it.each([
    ['two masked links', '[a](https://a.example) [b](https://b.example)', ['\\[a](', '\\[b](']],
    ['a link behind a backslash', '\\[a](https://a.example)', ['\\\\\\[a](']],
    ['a quote and a subtext line', '> q\n-# s', ['\\> q', '\\-# s']],
  ])('escapes %s', async (_, text, expected) => {
    const test = harness();
    command(test, 'lab.echo').mockImplementation((context) =>
      context.reply({ key: 'lab.said', params: { text: String(context.options['text']) }, public: true }),
    );

    await test.send(echo(text));

    for (const part of expected) expect(test.texts()[0]).toContain(part);
  });

  it('leaves no mention, command link or timestamp of a member text live', async () => {
    const test = harness();
    command(test, 'lab.echo').mockImplementation((context) =>
      context.reply({ key: 'lab.said', params: { text: String(context.options['text']) }, public: true }),
    );

    await test.send(echo('<@1> <@&2> <#3> </ban:4> <t:5:R> \\<@6>'));

    const [content] = test.texts();
    expect(content).toContain('\\<@1>');
    expect(content).toContain('\\</ban:4>');
    // Every "<" is behind an odd number of backslashes: one that escapes it.
    expect(content?.match(/\\*</g)?.every((run) => run.length % 2 === 0)).toBe(true);
  });

  it.each<[string, (test: Harness) => Promise<void>]>([
    ['a reply', (t) => t.send(echo())],
    ['the edit of a deferred reply', (t) => t.send(slash('lock'))],
    [
      'a follow-up',
      (t) => {
        command(t, 'lab.echo').mockImplementation(async (context) => {
          await context.reply({ key: 'lab.done' });
          await context.reply({ key: 'lab.done' });
        });
        return t.send(echo());
      },
    ],
    [
      'the update of a message',
      (t) => {
        vi.mocked(present(t.bot.components['press'])).mockImplementation((context) =>
          context.update({ key: 'lab.done' }),
        );
        return t.send(button('lab:v1:press:1'));
      },
    ],
    [
      'the notice of a failure',
      (t) => {
        command(t, 'lab.lock').mockRejectedValue(new Error('no'));
        return t.send(slash('lock'));
      },
    ],
  ])('asks Discord for no link preview on %s', async (_, run) => {
    const test = harness();

    await run(test);

    const sent = test.calls.flatMap(({ body }) => {
      const data = (body?.['data'] ?? body) as { content?: string; flags?: number } | undefined;
      return data?.content === undefined ? [] : [data.flags ?? 0];
    });
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((flags) => (flags & MessageFlags.SuppressEmbeds) !== 0)).toBe(true);
  });

  it('builds buttons with the id of the module, and refuses one it does not declare', async () => {
    const test = harness();
    const button = (action: string) => ({ action, shortId: 'a1', labelKey: 'lab.button' });
    command(test, 'lab.echo')
      .mockImplementationOnce((context) => context.reply({ key: 'lab.done', buttons: [button('press')] }))
      .mockImplementationOnce((context) => context.reply({ key: 'lab.done', buttons: [button('note')] }));

    await test.send(echo());
    await test.send(echo());

    expect(JSON.stringify(test.calls[0]?.body)).toContain('"custom_id":"lab:v1:press:a1"');
    expect(test.texts()[1]).toContain('ref-1');
  });

  it('defers as declared, after the checks, and edits the deferred reply', async () => {
    const test = harness();

    await test.send(slash('lock'));

    expect(test.calls.map(({ method }) => method)).toEqual(['post', 'patch']);
    expect(test.calls[0]?.body).toMatchObject({ type: 5 });
    expect(isEphemeral(test.calls[0]?.body)).toBe(false);
  });

  it('removes a public placeholder and reports the failure in private', async () => {
    const test = harness();
    command(test, 'lab.lock').mockRejectedValue(new Error('SECRET detail'));

    await test.send(slash('lock'));

    expect(test.calls.map(({ method }) => method)).toEqual(['post', 'delete', 'post']);
    expect(isEphemeral(test.calls[2]?.body)).toBe(true);
    expect(test.texts()).toEqual(['Something went wrong. Reference: ref-1']);
    expect(JSON.stringify([test.calls, test.entries])).not.toContain('SECRET');
  });

  it.each([
    [50013, /lacks a permission/],
    [50001, /cannot see or reach/],
  ])('explains Discord error %i and keeps its number in the log', async (code, text) => {
    const test = harness();
    command(test, 'lab.echo').mockRejectedValue(Object.assign(new Error('no'), { code }));

    await test.send(echo());

    expect(test.texts()).toEqual([expect.stringMatching(text)]);
    expect(test.entries.find(({ event }) => event === 'interaction.failed')?.fields).toMatchObject({
      ref: 'ref-1',
      code: String(code),
    });
  });

  it('reports a handler that answers nothing', async () => {
    const test = harness();
    command(test, 'lab.echo').mockResolvedValue(undefined);

    await test.send(echo());

    expect(test.texts()).toEqual([expect.stringContaining('ref-1')]);
  });

  it('accepts a deferred update that changes nothing', async () => {
    const test = harness();
    vi.mocked(present(test.bot.components['tap'])).mockResolvedValue(undefined);

    await test.send(button(`lab:v1:tap:${USER}`));

    expect(test.calls.map(({ body }) => body?.['type'])).toEqual([6]);
  });

  // Everyone reads the message, so the language is the one of the server.
  it.each<[string, string, number[]]>([
    ['at once', 'press', [7]],
    ['after the declared defer', 'tap', [6]],
  ])('updates the message of a component %s, mentioning nobody', async (_, action, types) => {
    const test = harness();
    test.ports.resolveLocale.mockResolvedValue({ member: 'en', guild: 'pt-BR', gender: null });
    vi.mocked(present(test.bot.components[action])).mockImplementation((context) =>
      context.update({ key: 'errors.denied' }),
    );

    await test.send(button(`lab:v1:${action}:1`));

    expect(test.calls.flatMap(({ body }) => (body?.['type'] === undefined ? [] : [body['type']]))).toEqual(types);
    expect(test.texts()).toEqual([expect.stringMatching(/não tem permissão/)]);
    expect(JSON.stringify(test.calls)).toContain('"allowed_mentions":{"parse":[]');
  });

  it('does not let a component update its message after replying', async () => {
    const test = harness();
    vi.mocked(present(test.bot.components['press'])).mockImplementation(async (context) => {
      await context.reply({ key: 'lab.done' });
      await context.update({ key: 'lab.done' });
    });

    await test.send(button('lab:v1:press:1'));

    expect(test.texts()).toEqual(['done', expect.stringContaining('ref-1')]);
  });

  it('refuses a reply whose visibility is not the one that was deferred', async () => {
    const test = harness();
    command(test, 'lab.lock').mockImplementation((context) => context.reply({ key: 'lab.done' }));

    await test.send(slash('lock'));

    expect(test.texts()).toEqual([expect.stringContaining('ref-1')]);
  });

  it('opens a modal as the first response', async () => {
    const test = harness();
    command(test, 'lab.form').mockImplementation((context) => context.showModal({ action: 'note', shortId: 'n1' }));

    await test.send(slash('form'));

    expect(test.calls).toHaveLength(1);
    expect(test.calls[0]?.body).toMatchObject({ type: 9, data: { custom_id: 'lab:v1:note:n1', title: 'Note' } });
  });
});

describe('autocomplete', () => {
  const typing = autocomplete('search', [{ type: 3, name: 'q', value: 'ab', focused: true }]);
  const choices = (test: Harness) => (test.calls[0]?.body?.['data'] as { choices: { name: string }[] }).choices;
  const completer = (test: Harness) => vi.mocked(present(test.bot.autocomplete['lab.search']));

  it('sends at most 25 choices and skips the cooldown', async () => {
    const test = harness();
    completer(test).mockImplementation((context) =>
      context.respond(Array.from({ length: 30 }, (_, index) => ({ label: 'x'.repeat(120), value: index }))),
    );

    await test.send(typing);

    expect(choices(test)).toHaveLength(25);
    expect(choices(test)[0]?.name).toHaveLength(100);
    expect(test.ports.checkCooldown).not.toHaveBeenCalled();
  });

  it('drops the choices Discord would refuse the whole answer for, before counting 25', async () => {
    const test = harness();
    const good = Array.from({ length: 25 }, (_, index) => ({ label: 'ok', value: `v${index}` }));
    completer(test).mockImplementation((context) =>
      context.respond([
        { label: 'long', value: 'x'.repeat(101) },
        { label: 'empty', value: '' },
        { label: 'not a number', value: Number.NaN },
        { label: 'endless', value: Number.POSITIVE_INFINITY },
        { label: '', value: 'nameless' },
        ...good,
      ]),
    );

    await test.send(typing);

    expect(choices(test)).toEqual(good.map(({ label, value }) => ({ name: label, value })));
  });

  it('sends a choice name as plain text, which Discord does not format', async () => {
    const test = harness();
    completer(test).mockImplementation((context) =>
      context.respond([{ labelKey: 'lab.said', params: { text: 'my_item' }, value: 'a' }]),
    );

    await test.send(typing);

    expect(choices(test)[0]?.name).toBe('said my_item');
  });

  it('answers a refusal with an empty list', async () => {
    const test = harness();
    test.ports.authorize.mockResolvedValue({ allowed: false, reasonKey: 'errors.denied' });

    await test.send(typing);

    expect(test.handled()).toBe(0);
    expect(choices(test)).toEqual([]);
  });
});
