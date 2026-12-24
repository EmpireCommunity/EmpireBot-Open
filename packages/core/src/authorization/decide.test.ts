import type { AuthorizationFacts, AuthorizationRequest, FactRole, FactRule } from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { type Circumstances, decide, TWO_FACTOR_CLOCK_SKEW_MS, TWO_FACTOR_VALID_MS } from './decide.js';
import { acceptsNoCommandRule, skipsBlockAndModuleSwitch } from './exemptions.js';
import { DANGEROUS_PERMISSIONS, VIEW_AND_SPEAK_PERMISSIONS } from './permissions.js';
import { type Giving, mayCarry } from './roles.js';

const GUILD = '1';
const OWNER = '10';
const ACTOR = '11';
const PEER = '12';
const BOSS = '13';
const BOT = '14';
const CHANNEL = '20';
const CATEGORY = '21';
const THREAD = '22';

const SEND = VIEW_AND_SPEAK_PERMISSIONS.SendMessages;
const CONNECT = VIEW_AND_SPEAK_PERMISSIONS.Connect;
const REACT = 1n << 6n;
const BAN = DANGEROUS_PERMISSIONS.BanMembers;
const ADMIN = DANGEROUS_PERMISSIONS.Administrator;
const MANAGE_GUILD = DANGEROUS_PERMISSIONS.ManageGuild;

const role = (roleId: string, position: number, permissions = 0n, managed = false): FactRole => ({
  roleId,
  position,
  permissions: String(permissions),
  managed,
});

// Positions: everyone 0, color 1, member 2, helper 3, mod 5, boss 8, bot 9, top 10.
const ROLES = [
  role(GUILD, 0, SEND),
  role('color', 1),
  role('member', 2),
  role('helper', 3, SEND),
  role('mod', 5, BAN),
  role('boss', 8),
  role('bot', 9),
  role('top', 10),
  role('integration', 1, 0n, true),
];
const withColor = (permissions: bigint) => [
  ...ROLES.filter(({ roleId }) => roleId !== 'color'),
  role('color', 1, permissions),
];

const NOW = new Date('2026-12-09T12:00:00Z');
const ago = (milliseconds: number) => new Date(NOW.getTime() - milliseconds);

const member = (userId: string, ...roleIds: string[]) => ({ userId, roleIds });
const MEMBERS = [member(OWNER), member(ACTOR, 'mod'), member(PEER, 'member'), member(BOSS, 'boss'), member(BOT, 'bot')];
const withPeer = (...roleIds: string[]) => [
  member(PEER, ...roleIds),
  ...MEMBERS.filter(({ userId }) => userId !== PEER),
];

function facts(overrides: Partial<AuthorizationFacts> = {}): AuthorizationFacts {
  return {
    guild: { ownerId: OWNER, left: false },
    mirror: { synced: true, fresh: true },
    roles: ROLES,
    members: MEMBERS,
    grants: [],
    rules: [],
    channel: { parentId: CATEGORY },
    roleOverwriteAllows: [],
    roleGrants: [],
    roleRestricts: false,
    powerSettings: [],
    verifiedAt: ago(1000),
    suspended: false,
    ...overrides,
  };
}

const grant = (roleId: string, effect: 'allow' | 'deny' = 'allow') => ({ roleId, effect });
const rule = (subjectType: FactRule['subjectType'], subjectId: string, effect: FactRule['effect']): FactRule => ({
  subjectType,
  subjectId,
  effect,
});

type Parts = Record<string, unknown>;

/** A member in a channel, with the roles the interaction delivered. */
function ask(parts: Parts = {}, userId = ACTOR, actorRoleIds = ['mod']): AuthorizationRequest {
  return {
    actor: { kind: 'member', userId },
    guildId: GUILD,
    channelId: CHANNEL,
    command: 'mod.ban',
    capability: 'mod.ban',
    interaction: { actorRoleIds },
    ...parts,
  } as unknown as AuthorizationRequest;
}

const open = (parts: Parts = {}, userId = ACTOR, actorRoleIds = ['mod']) =>
  ask({ capability: undefined, public: true, command: 'fun.roll', ...parts }, userId, actorRoleIds);

const unattended = (kind: 'panel' | 'system', parts: Parts = {}) =>
  ask({
    actor: kind === 'panel' ? { kind, userId: ACTOR } : { kind, origin: 'mod.expiry' },
    interaction: undefined,
    channelId: undefined,
    command: undefined,
    ...parts,
  });

function check(request: AuthorizationRequest, given = facts(), circumstances: Partial<Circumstances> = {}) {
  const capability = request.capability === undefined ? undefined : { sensitive: false, setup: false };
  const known = { capability, botUserId: BOT, originDeclared: true, requireTwoFactor: true, now: NOW, rolePower: [] };
  return decide(request, given, { ...known, ...circumstances });
}

const sensitive = { capability: { sensitive: true, setup: false } };
const setup = { capability: { sensitive: false, setup: true } };

describe('a suspension of the actor', () => {
  const held = { grants: [grant('mod')], suspended: true };

  it.each<[string, AuthorizationRequest, Partial<Circumstances>, string | null]>([
    ['refuses a sensitive capability', ask(), sensitive, 'actor_suspended'],
    ['refuses it from the panel too', unattended('panel'), sensitive, 'actor_suspended'],
    ['refuses it where two-factor is not asked', ask(), { ...sensitive, requireTwoFactor: false }, 'actor_suspended'],
    ['leaves a capability that is not sensitive', ask(), {}, null],
    ['does not reach the owner', ask({}, OWNER, []), sensitive, null],
  ])('%s', (_, request, circumstances, expected) => {
    expect(check(request, facts(held), circumstances)).toBe(expected);
  });
});

describe('resolution', () => {
  it.each<[string, AuthorizationRequest, Partial<AuthorizationFacts>, string | null]>([
    ['no grant means no', ask(), {}, 'denied'],
    ['a grant of a role of the actor', ask(), { grants: [grant('mod')] }, null],
    ['a grant of another role', ask(), { grants: [grant('boss')] }, 'denied'],
    ['a grant of @everyone', ask(), { grants: [grant(GUILD)] }, null],
    ['a deny over a grant', ask(), { grants: [grant(GUILD), grant('mod', 'deny')] }, 'denied'],
    ['the owner without a grant', ask({}, OWNER, []), {}, null],
    ['the owner against a deny', ask({}, OWNER, []), { grants: [grant(GUILD, 'deny')] }, null],
    ['a public command', open(), {}, null],
    ['a public command with a role deny rule', open(), { rules: [rule('role', 'mod', 'deny')] }, 'denied'],
    ['an allow list that names no role of the actor', open(), { rules: [rule('role', 'boss', 'allow')] }, 'denied'],
    ['an allow list that names one', open(), { rules: [rule('role', 'mod', 'allow')] }, null],
    ['an allow list that names @everyone', open(), { rules: [rule('role', GUILD, 'allow')] }, null],
    ['an allow rule is not a grant', ask(), { rules: [rule('role', 'mod', 'allow')] }, 'denied'],
    ['a cooldown row restricts no role', open(), { rules: [rule('role', 'boss', null)] }, null],
  ])('%s', (_, request, given, expected) => {
    expect(check(request, facts(given))).toBe(expected);
  });

  it('refuses a capability no manifest declares, even for the owner', () => {
    expect(check(ask({}, OWNER, []), facts(), { capability: undefined })).toBe('denied');
  });

  it.each<[string, Parts]>([
    ['neither a capability nor public', { capability: undefined }],
    ['both', { public: true }],
    ['public without a command', { capability: undefined, public: true, command: undefined }],
  ])('refuses a request with %s', (_, parts) => {
    expect(check(ask(parts, OWNER, []))).toBe('denied');
  });

  it.each([
    ['Administrator', ADMIN],
    ['Manage Server', MANAGE_GUILD],
  ])('gives %s the setup capabilities and nothing else', (_, permission) => {
    const roles = [...ROLES, role('staff', 4, permission)];
    const request = ask({}, ACTOR, ['staff']);

    expect(check(request, facts({ roles }), setup)).toBeNull();
    expect(check(request, facts({ roles }))).toBe('denied');
  });
});

describe('channel rules', () => {
  const inThread = (threadParentId: string | null) =>
    open({ channelId: THREAD, interaction: { actorRoleIds: ['mod'], threadParentId } });

  it.each<[string, AuthorizationRequest, readonly FactRule[], string | null]>([
    ['a deny of the channel', open(), [rule('channel', CHANNEL, 'deny')], 'channel_not_allowed'],
    ['a deny of the category', open(), [rule('channel', CATEGORY, 'deny')], 'channel_not_allowed'],
    ['an allow list of another channel', open(), [rule('channel', '99', 'allow')], 'channel_not_allowed'],
    ['an allow list of this channel', open(), [rule('channel', CHANNEL, 'allow')], null],
    ['a thread under an allowed channel', inThread(CHANNEL), [rule('channel', CHANNEL, 'allow')], null],
    ['a thread under a denied channel', inThread(CHANNEL), [rule('channel', CHANNEL, 'deny')], 'channel_not_allowed'],
    ['a thread with an unknown parent', inThread(null), [rule('channel', '99', 'deny')], 'channel_not_allowed'],
    ['an unknown parent without channel rules', inThread(null), [rule('role', 'boss', 'deny')], null],
    ['a request that names no channel', open({ channelId: undefined }), [rule('channel', CHANNEL, 'deny')], null],
  ])('%s', (_, request, rules, expected) => {
    expect(check(request, facts({ rules }))).toBe(expected);
  });

  it('refuses when the mirror does not hold the channel and the command has a channel rule', () => {
    const rules = [rule('channel', '99', 'deny')];

    expect(check(open(), facts({ rules, channel: null }))).toBe('channel_not_allowed');
    expect(check(open(), facts({ channel: null }))).toBeNull();
  });
});

describe('a mirror that is not fresh', () => {
  const stale = { mirror: { synced: true, fresh: false } };
  const granted = { grants: [grant('mod')] };

  it.each<[string, Partial<AuthorizationFacts>]>([
    ['never synchronized', { mirror: { synced: false, fresh: false } }],
    ['without the server', { guild: null }],
    ['of a server the bot left', { guild: { ownerId: OWNER, left: true } }],
  ])('refuses everything when %s', (_, given) => {
    expect(check(ask({}, OWNER, []), facts(given))).toBe('permissions_unavailable');
  });

  it('still resolves an interaction with the stored rows', () => {
    expect(check(ask(), facts({ ...stale, ...granted }))).toBeNull();
  });

  it('refuses sensitive capabilities and role changes', () => {
    expect(check(ask(), facts({ ...stale, ...granted }), sensitive)).toBe('permissions_unavailable');
    const change = ask({ target: { roleId: 'color' } });
    expect(check(change, facts({ ...stale, ...granted }))).toBe('permissions_unavailable');
  });

  it.each(['panel', 'system'] as const)('refuses the %s', (kind) => {
    expect(check(unattended(kind), facts({ ...stale, ...granted }))).toBe('permissions_unavailable');
  });

  it('does not take a user it does not list as one without roles', () => {
    const request = ask({ target: { userId: '77' } });

    expect(check(request, facts({ ...stale, ...granted }))).toBe('permissions_unavailable');
    expect(check(request, facts(granted))).toBeNull();
  });
});

describe('actors without an interaction', () => {
  it('resolves the panel from the mirror, for members only', () => {
    const granted = { grants: [grant('mod')] };

    expect(check(unattended('panel'), facts(granted))).toBeNull();
    expect(check(unattended('panel'), facts({ ...granted, members: [] }))).toBe('denied');
  });

  it('allows work the bot starts for a declared capability, never against the owner or the bot', () => {
    expect(check(unattended('system'))).toBeNull();
    expect(check(unattended('system'), facts(), { originDeclared: false })).toBe('denied');
    expect(check(unattended('system'), facts(), { capability: undefined })).toBe('denied');
    expect(check(unattended('system', { target: { userId: PEER } }))).toBeNull();
    expect(check(unattended('system', { target: { userId: OWNER } }))).toBe('target_owner');
    expect(check(unattended('system', { target: { userId: BOT } }))).toBe('target_bot');
    expect(check(unattended('system', { target: { roleId: 'color', userId: OWNER } }))).toBe('target_owner');
  });
});

describe('recent two-factor verification', () => {
  const granted = { grants: [grant('mod')] };
  const at = (verifiedAt: Date | null, request = ask(), more: Partial<Circumstances> = {}) =>
    check(request, facts({ ...granted, verifiedAt }), { ...sensitive, ...more });

  it.each<[string, Date | null, string | null]>([
    ['no record', null, 'two_factor_required'],
    ['a record just inside 30 days', ago(TWO_FACTOR_VALID_MS), null],
    ['a record older than 30 days', ago(TWO_FACTOR_VALID_MS + 1), 'two_factor_required'],
    // web writes the record: a date ahead of the clock must not outlive the 30 days.
    ['a record ahead by no more than the clock skew', ago(-TWO_FACTOR_CLOCK_SKEW_MS), null],
    ['a record further in the future', ago(-TWO_FACTOR_CLOCK_SKEW_MS - 1), 'two_factor_required'],
  ])('with %s', (_, verifiedAt, expected) => {
    expect(at(verifiedAt)).toBe(expected);
  });

  it('is asked of the owner too, and of the panel', () => {
    expect(at(null, ask({}, OWNER, []))).toBe('two_factor_required');
    expect(at(null, unattended('panel'))).toBe('two_factor_required');
  });

  it('is not asked of work the bot starts, of other capabilities, or when development turned it off', () => {
    expect(at(null, unattended('system'))).toBeNull();
    expect(check(ask(), facts({ ...granted, verifiedAt: null }))).toBeNull();
    expect(at(null, ask(), { requireTwoFactor: false })).toBeNull();
  });
});

describe('hierarchy on a member', () => {
  const on = (userId: string, given: Partial<AuthorizationFacts> = {}, request: Parts = {}) =>
    check(ask({ target: { userId }, ...request }), facts({ grants: [grant('mod')], ...given }));

  it.each([
    ['a lower member', PEER, null],
    ['a higher member', BOSS, 'target_above_you'],
    ['oneself', ACTOR, 'target_self'],
    ['the owner', OWNER, 'target_owner'],
    ['the bot', BOT, 'target_bot'],
  ])('on %s', (_, userId, expected) => {
    expect(on(userId)).toBe(expected);
  });

  it('refuses an equal position', () => {
    expect(on(PEER, { members: withPeer('mod') })).toBe('target_above_you');
  });

  it('asks the bot to be above the member, whoever orders', () => {
    const request = ask({ target: { userId: PEER } }, OWNER, []);

    expect(check(request, facts({ members: withPeer('top') }))).toBe('target_above_bot');
  });

  it('takes the roles the interaction delivered over the older mirror', () => {
    const delivered = (userId: string, targetRoleIds: string[]) => ({
      interaction: { actorRoleIds: ['mod'], targetUserId: userId, targetRoleIds },
    });

    expect(on(PEER, {}, delivered(PEER, ['boss']))).toBe('target_above_you');
    expect(on(BOSS, {}, delivered(BOSS, ['member']))).toBeNull();
    // Delivered for somebody else, they say nothing about this target.
    expect(on(BOSS, {}, delivered(PEER, ['member']))).toBe('target_above_you');
  });

  it('refuses a target with a role the mirror does not know, and gives the actor nothing for one', () => {
    const delivered = { actorRoleIds: ['mod'], targetUserId: PEER, targetRoleIds: ['unknown'] };

    expect(on(PEER, {}, { interaction: delivered })).toBe('permissions_unavailable');
    expect(on(PEER, {}, { interaction: { actorRoleIds: ['unknown'] } })).toBe('denied');
  });

  it('refuses without knowing the bot', () => {
    const request = ask({ target: { userId: PEER } }, OWNER, []);

    expect(check(request, facts(), { botUserId: undefined })).toBe('permissions_unavailable');
  });
});

describe('role changes ordered by staff', () => {
  const change = (target: Parts, given: Partial<AuthorizationFacts> = {}, userId = ACTOR, held = ['mod']) =>
    check(ask({ target }, userId, held), facts({ grants: [grant('mod')], ...given }));

  it.each<[string, Parts, string | null]>([
    ['a lower role on a lower member', { roleId: 'color', userId: PEER }, null],
    ['a lower role for later', { roleId: 'color' }, null],
    ['the role of the actor', { roleId: 'mod' }, 'role_above_you'],
    ['a higher role', { roleId: 'boss', userId: PEER }, 'role_above_you'],
    ['a lower role on a higher member', { roleId: 'color', userId: BOSS }, 'target_above_you'],
    ['a role of their own', { roleId: 'color', userId: ACTOR }, 'target_self'],
    ['@everyone', { roleId: GUILD, userId: PEER }, 'role_not_assignable'],
    ['a role of an integration', { roleId: 'integration', userId: PEER }, 'role_not_assignable'],
    ['a role the mirror does not know', { roleId: 'unknown', userId: PEER }, 'permissions_unavailable'],
  ])('%s', (_, target, expected) => {
    expect(change(target)).toBe(expected);
  });

  it('asks the bot to be above the role, not above the member', () => {
    expect(change({ roleId: 'top' }, {}, OWNER, [])).toBe('role_above_bot');
    expect(change({ roleId: 'color', userId: PEER }, { members: withPeer('top') }, OWNER, [])).toBeNull();
  });

  it('lets the owner give a role of their own and one they have no permission of', () => {
    expect(change({ roleId: 'mod', userId: OWNER }, {}, OWNER, [])).toBeNull();
  });

  it('refuses a role with a permission the actor lacks, also one gained after it was configured', () => {
    const target = { roleId: 'color', userId: PEER };

    expect(change(target, { roles: withColor(MANAGE_GUILD) })).toBe('role_permissions');
    // What the actor holds, they may give.
    expect(change(target, { roles: withColor(BAN) })).toBeNull();
  });

  it('counts a dangerous channel overwrite as part of the role', () => {
    const overwrite = { roleOverwriteAllows: [String(MANAGE_GUILD)] };

    expect(change({ roleId: 'color', userId: PEER }, overwrite)).toBe('role_permissions');
  });
});

describe('a role a member chooses', () => {
  const choose = (roleId: string, given: Partial<AuthorizationFacts> = {}) =>
    check(open({ target: { roleId, userId: PEER } }, PEER, ['member']), facts({ verifiedAt: null, ...given }));

  it('needs no position above it, no grant and no two-factor', () => {
    expect(choose('helper')).toBeNull();
  });

  it.each([
    ['above the bot', 'top', 'role_above_bot'],
    ['of an integration', 'integration', 'role_not_assignable'],
    ['that is @everyone', GUILD, 'role_not_assignable'],
    ['with a permission the member lacks', 'mod', 'role_permissions'],
  ])('refuses one %s', (_, roleId, expected) => {
    expect(choose(roleId)).toBe(expected);
  });

  it('refuses a dangerous overwrite', () => {
    expect(choose('color', { roleOverwriteAllows: [String(BAN)] })).toBe('role_permissions');
  });

  it.each<[string, Parts]>([
    ['on another member', { target: { roleId: 'color', userId: BOSS } }],
    ['without the member', { target: { roleId: 'color' } }],
    ['that is an action on a member', { target: { userId: BOSS } }],
  ])('denies a public request %s', (_, parts) => {
    expect(check(open(parts, PEER, ['member']))).toBe('denied');
  });

  it('still obeys the rules of its command', () => {
    expect(choose('helper', { rules: [rule('channel', CHANNEL, 'deny')] })).toBe('channel_not_allowed');
  });
});

describe('what a role may carry', () => {
  it.each<[Giving, bigint, bigint, bigint, boolean]>([
    ['staff', BAN, 0n, BAN, true],
    ['staff', BAN, 0n, 0n, false],
    ['staff', 0n, REACT, 0n, true],
    ['self', SEND, 0n, SEND, true],
    ['self', CONNECT, 0n, SEND, false],
    ['self', BAN, 0n, BAN, false],
    ['verification', CONNECT, 0n, 0n, true],
    ['verification', REACT, 0n, 0n, false],
    ['verification', REACT, 0n, REACT, true],
    ['verification', 0n, BAN, 0n, false],
    ['rule', REACT, 0n, 0n, true],
    ['rule', ADMIN, 0n, ADMIN, false],
    ['rule', 0n, BAN, 0n, false],
  ])('given as %s with %s, overwrites %s and %s held: %s', (giving, permissions, overwriteAllows, holder, allowed) => {
    expect(mayCarry(giving, { permissions, overwriteAllows }, holder)).toBe(allowed);
  });
});

describe('what no server can keep a member from', () => {
  it('lists the core commands by name', () => {
    expect(['core.data.export', 'core.data.delete', 'core.preferences'].every(acceptsNoCommandRule)).toBe(true);
    expect(['core.data.export', 'core.data.delete'].every(skipsBlockAndModuleSwitch)).toBe(true);
    expect(skipsBlockAndModuleSwitch('core.preferences')).toBe(false);
  });

  it('gives nothing to a command that only looks like one', () => {
    for (const command of ['sample.data.export', 'core-x.data.delete', 'core.data', 'core.preferences.x']) {
      expect(acceptsNoCommandRule(command)).toBe(false);
      expect(skipsBlockAndModuleSwitch(command)).toBe(false);
    }
  });
});
