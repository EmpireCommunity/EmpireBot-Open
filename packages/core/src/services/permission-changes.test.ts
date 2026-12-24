import {
  NO_MEMBER_DATA,
  type CommandRuleEntry,
  type GrantEntry,
  type ModuleManifest,
  type PermissionSet,
} from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { catalogOf, planPermissionChange } from './permission-changes.js';

const GUILD = '1';
const OWNER = '10';
const ACTOR = '11';
const MINE = '100';
const BELOW = '101';
const ABOVE = '102';
const ADMIN = '103';
const GONE = '999';
const CHANNEL = '200';

const manifest: ModuleManifest = {
  id: 'lab',
  data: NO_MEMBER_DATA,
  capabilities: [{ key: 'lab.ban', sensitive: true }],
  commands: [
    { key: 'lab.ban', capability: 'lab.ban' },
    { key: 'lab.hello', public: true },
  ],
};
const core: ModuleManifest = {
  id: 'core',
  data: NO_MEMBER_DATA,
  capabilities: [{ key: 'core.permissions.manage', sensitive: true }],
  commands: [{ key: 'core.preferences', public: true }],
};
const catalog = catalogOf([core, manifest]);

const role = (roleId: string, position: number, permissions = '0') => ({
  roleId,
  position,
  permissions,
  managed: false,
});
const roles = [role(GUILD, 0), role(BELOW, 1), role(MINE, 5), role(ABOVE, 7), role(ADMIN, 6, '8')];

const grant = (roleId: string, capability: string, effect: 'allow' | 'deny' = 'allow'): GrantEntry => ({
  roleId,
  capability,
  effect,
});
const rule = (
  commandKey: string,
  subjectType: 'role' | 'channel',
  subjectId: string,
  effect: 'allow' | 'deny' | null = 'deny',
  cooldownSeconds: number | null = null,
): CommandRuleEntry => ({ commandKey, subjectType, subjectId, effect, cooldownSeconds });

interface Case {
  readonly stored?: Partial<PermissionSet>;
  /** What is added to the stored entries; `drop` removes them all. */
  readonly add?: Partial<PermissionSet>;
  readonly drop?: boolean;
  readonly actor?: string;
  readonly actorRoles?: readonly string[];
  /** Roles members get by themselves. */
  readonly selfGiven?: readonly string[];
  readonly holders?: readonly { readonly roleId: string; readonly count: number }[];
  readonly confirmed?: boolean;
}

function plan({
  stored = {},
  add = {},
  drop = false,
  actor = ACTOR,
  actorRoles = [MINE],
  selfGiven = [],
  holders = [],
  confirmed = false,
}: Case) {
  const before = { grants: stored.grants ?? [], commandRules: stored.commandRules ?? [] };
  const kept = drop ? { grants: [], commandRules: [] } : before;
  return planPermissionChange({
    guildId: GUILD,
    actor: { userId: actor, roleIds: actorRoles },
    snapshot: {
      ownerId: OWNER,
      roles,
      channelIds: [CHANNEL],
      actorRoleIds: [],
      stored: before,
      settings: [],
      holders,
    },
    wanted: {
      grants: [...kept.grants, ...(add.grants ?? [])],
      commandRules: [...kept.commandRules, ...(add.commandRules ?? [])],
    },
    catalog,
    selfGiven: new Map(selfGiven.map((roleId) => [roleId, 'roles.joinRoleIds'])),
    confirmed,
  });
}

const holdsBan = { grants: [grant(MINE, 'lab.ban')] };
const orphanAllow = { commandRules: [rule('lab.ban', 'role', GONE, 'allow')] };

const CASES: readonly [string, Case, string | null][] = [
  ['grant what they hold to a role below', { stored: holdsBan, add: { grants: [grant(BELOW, 'lab.ban')] } }, null],
  ['grant what they do not hold', { add: { grants: [grant(BELOW, 'lab.ban')] } }, 'denied'],
  [
    'grant what a deny takes from them',
    {
      stored: { grants: [grant(MINE, 'lab.ban'), grant(GUILD, 'lab.ban', 'deny')] },
      add: { grants: [grant(BELOW, 'lab.ban')] },
    },
    'denied',
  ],
  [
    'grant to their own highest role',
    { actorRoles: [ADMIN], add: { grants: [grant(ADMIN, 'core.permissions.manage')] } },
    'role_above_you',
  ],
  ['grant a capability nobody declares', { add: { grants: [grant(BELOW, 'lab.x')] } }, 'unknown_entry'],
  ['grant to a role above', { stored: holdsBan, add: { grants: [grant(ABOVE, 'lab.ban')] } }, 'role_above_you'],
  ['take away what they do not hold', { stored: { grants: [grant(BELOW, 'lab.ban')] }, drop: true }, 'denied'],
  [
    'turn a deny into an allow of what they do not hold',
    {
      stored: { grants: [grant(BELOW, 'lab.ban', 'deny')] },
      drop: true,
      add: { grants: [grant(BELOW, 'lab.ban')] },
    },
    'denied',
  ],
  [
    'turn a deny into an allow for a role above',
    {
      stored: { commandRules: [rule('lab.hello', 'role', ABOVE, 'deny')] },
      drop: true,
      add: { commandRules: [rule('lab.hello', 'role', ABOVE, 'allow')] },
    },
    'role_above_you',
  ],
  ['send an entry back unchanged', { stored: { grants: [grant(ABOVE, 'lab.ban')] } }, null],
  ['grant to a role that is gone', { stored: holdsBan, add: { grants: [grant(GONE, 'lab.ban')] } }, 'unknown_entry'],
  [
    'grant a setup capability as an administrator, never granted it',
    { actorRoles: [ADMIN], add: { grants: [grant(BELOW, 'core.permissions.manage')] } },
    null,
  ],
  ['do all of it as the owner', { actor: OWNER, add: { grants: [grant(ABOVE, 'lab.ban')] } }, null],
  ['restrict @everyone from a public command', { add: { commandRules: [rule('lab.hello', 'role', GUILD)] } }, null],
  ['restrict a public command in a channel', { add: { commandRules: [rule('lab.hello', 'channel', CHANNEL)] } }, null],
  ['restrict a role above', { add: { commandRules: [rule('lab.hello', 'role', ABOVE)] } }, 'role_above_you'],
  [
    'rule a command whose capability they lack',
    { add: { commandRules: [rule('lab.ban', 'channel', CHANNEL)] } },
    'denied',
  ],
  [
    'override a cooldown of it',
    { add: { commandRules: [rule('lab.ban', 'role', BELOW, null, 0)] } },
    'denied',
  ],
  ['remove an orphan allow without the capability', { stored: orphanAllow, drop: true }, 'denied'],
  [
    'remove an orphan allow with it',
    { stored: { ...holdsBan, ...orphanAllow }, drop: true, add: holdsBan },
    null,
  ],
  [
    'add a rule for a role that is gone',
    { stored: holdsBan, add: { commandRules: [rule('lab.ban', 'role', GONE)] } },
    'unknown_entry',
  ],
  ['rule a command nobody declares', { add: { commandRules: [rule('lab.nope', 'role', BELOW)] } }, 'unknown_entry'],
  ['remove such a rule', { stored: { commandRules: [rule('old.cmd', 'channel', GONE)] }, drop: true }, null],
  [
    'rule a command that takes none',
    { actor: OWNER, add: { commandRules: [rule('core.preferences', 'role', BELOW)] } },
    'rule_not_allowed',
  ],
];

describe('whoever changes grants and command rules can', () => {
  it.each(CASES)('%s: %j', (_, change, refusal) => {
    const planned = plan(change);

    expect('refusal' in planned ? planned.refusal : null).toBe(refusal);
  });
});

describe('the plan of an allowed change', () => {
  it('writes only the difference, one audit entry for each', () => {
    const stored = { grants: [grant(BELOW, 'lab.ban'), grant(MINE, 'lab.ban')] };

    const planned = plan({
      stored,
      drop: true,
      add: { grants: [grant(MINE, 'lab.ban'), grant(BELOW, 'lab.ban', 'deny')] },
      actor: OWNER,
    });

    expect(planned).toMatchObject({
      changes: { savedGrants: [grant(BELOW, 'lab.ban', 'deny')], removedGrants: [] },
      entries: [{ targetKind: 'role', targetId: BELOW, detail: { change: 'changed', effect: 'deny' } }],
    });
  });
});

describe('the plan of a refused change', () => {
  it('names the first refused entry and the ids of all, each once, without one nobody found', () => {
    const planned = plan({
      add: {
        grants: [grant(GONE, 'lab.ban'), grant(BELOW, 'lab.ban'), grant(ABOVE, 'lab.ban')],
        commandRules: [rule('lab.ban', 'role', BELOW), rule('lab.ban', 'channel', CHANNEL)],
      },
    });

    // The first is of a role that does not exist: what was sent as its id is not repeated.
    expect(planned).toMatchObject({
      refusal: 'unknown_entry',
      refused: { detail: { refusedIds: `${BELOW} ${ABOVE} ${CHANNEL}`, refusedIdCount: 3 } },
    });
  });

  it('cuts a long list of ids and keeps their number', () => {
    const grants = Array.from({ length: 101 }, (_, index) => grant(String(1000 + index), 'lab.ban'));

    const planned = plan({ stored: { grants }, drop: true });

    expect(planned).toMatchObject({ refused: { targetId: '1000', detail: { refusedIdCount: 101 } } });
    const listed = 'refused' in planned ? String(planned.refused?.detail?.['refusedIds']).split(' ') : [];
    expect(listed).toEqual(grants.slice(0, 100).map(({ roleId }) => roleId));
  });
});

describe('a role members get by themselves', () => {
  const offered = { actor: OWNER, selfGiven: [BELOW] };
  const allow = { grants: [grant(BELOW, 'lab.ban')] };
  const deny = { grants: [grant(BELOW, 'lab.ban', 'deny')] };

  it.each([
    ['a new allow', { ...offered, add: allow }],
    ['a deny turned into an allow', { ...offered, stored: deny, drop: true, add: allow }],
  ] as const)('takes no capability, not even from the owner: %s', (_, given) => {
    expect(plan(given)).toMatchObject({
      refusal: 'role_self_given',
      refused: { targetId: BELOW, detail: { setting: 'roles.joinRoleIds', refusedIds: BELOW } },
    });
  });

  it.each([
    ['a deny', { ...offered, add: deny }],
    ['a removal', { ...offered, stored: allow, drop: true }],
    ['an entry sent back unchanged', { ...offered, stored: allow }],
  ] as const)('still takes %s', (_, given) => {
    expect(plan(given)).toHaveProperty('changes');
  });
});

describe('a role that members hold already', () => {
  const given = { actor: OWNER, add: { grants: [grant(BELOW, 'lab.ban')] }, holders: [{ roleId: BELOW, count: 12 }] };

  it('gets a capability only after a yes', () => {
    expect(plan(given)).toEqual({ refusal: 'confirm_role_held', held: [{ roleId: BELOW, count: 12 }] });
    expect(plan({ ...given, confirmed: true })).toHaveProperty('changes');
  });

  it('gets a deny without asking', () => {
    expect(plan({ ...given, add: { grants: [grant(BELOW, 'lab.ban', 'deny')] } })).toHaveProperty('changes');
  });
});
