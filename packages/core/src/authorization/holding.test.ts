// authorize and the verification page ask the same of a person's roles: a table on the same facts for both.
import type { AuthorizationFacts, AuthorizationRequest } from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { decide } from './decide.js';
import { holdsCapability } from './holding.js';
import { DANGEROUS_PERMISSIONS } from './permissions.js';

const GUILD = '1';
const PERSON = '11';
const ROLE = '5';
const OTHER = '6';
const { Administrator, ManageGuild, BanMembers } = DANGEROUS_PERMISSIONS;

type Grant = readonly [roleId: string, effect: 'allow' | 'deny'];

describe('holding a capability', () => {
  it.each<[string, string, bigint, readonly Grant[], boolean]>([
    ['no grant', 'lab.manage', 0n, [], false],
    ['a grant of a role of theirs', 'lab.manage', 0n, [[ROLE, 'allow']], true],
    ['a grant of @everyone', 'lab.manage', 0n, [[GUILD, 'allow']], true],
    ['a grant of a role they lack', 'lab.manage', 0n, [[OTHER, 'allow']], false],
    ['a deny over a grant', 'lab.manage', 0n, [[GUILD, 'allow'], [ROLE, 'deny']], false],
    ['a deny alone', 'lab.manage', 0n, [[ROLE, 'deny']], false],
    ['Manage Server, a setup capability', 'core.setup', ManageGuild, [], true],
    ['Administrator, over a deny of a setup one', 'core.setup', Administrator, [[ROLE, 'deny']], true],
    ['Administrator, any other capability', 'lab.manage', Administrator, [], false],
    ['another dangerous permission', 'core.setup', BanMembers, [], false],
  ])('is the same to both with %s', (_, capability, permissions, grants, held) => {
    const roles = [
      { roleId: GUILD, position: 0, permissions: '0', managed: false },
      { roleId: ROLE, position: 1, permissions: String(permissions), managed: false },
    ];
    const facts = {
      guild: { ownerId: '90', left: false },
      mirror: { synced: true, fresh: true },
      roles,
      members: [{ userId: PERSON, roleIds: [ROLE] }],
      grants: grants.map(([roleId, effect]) => ({ roleId, effect })),
      rules: [],
      channel: null,
      roleOverwriteAllows: [],
      roleGrants: [],
      roleRestricts: false,
      powerSettings: [],
      verifiedAt: null,
      suspended: false,
    } satisfies AuthorizationFacts;
    const request = { actor: { kind: 'panel', userId: PERSON }, guildId: GUILD, capability } as AuthorizationRequest;
    const rule = { sensitive: false, setup: capability === 'core.setup' };

    const allowed =
      decide(request, facts, { capability: rule, botUserId: undefined, originDeclared: false, requireTwoFactor: true, now: new Date(), rolePower: [] }) ===
      null;
    const holds = holdsCapability(
      {
        guildId: GUILD,
        roles: new Map(roles.map((role) => [role.roleId, role])),
        roleIds: [ROLE],
        grants: grants.map(([roleId, effect]) => ({ roleId, effect, capability })),
      },
      capability,
    );

    expect({ allowed, holds }).toEqual({ allowed: held, holds: held });
  });
});
