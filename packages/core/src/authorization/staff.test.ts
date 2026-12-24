import { describe, expect, it } from 'vitest';

import { DANGEROUS_PERMISSIONS } from './permissions.js';
import { isStaffMember } from './staff.js';

const role = (roleId: string, permissions: bigint) => ({
  roleId,
  position: 1,
  permissions: String(permissions),
  managed: false,
});

describe('who is staff', () => {
  const facts = {
    ownerId: '90',
    roleIds: ['101'],
    roles: [role('1', DANGEROUS_PERMISSIONS.BanMembers), role('101', DANGEROUS_PERMISSIONS.KickMembers)],
    grantedRoleIds: ['1'],
    suspended: false,
  };

  it('is not the suspended, save the owner, and never anyone by @everyone alone', () => {
    expect(isStaffMember('1', '40', facts)).toBe(true);
    expect(isStaffMember('1', '40', { ...facts, suspended: true })).toBe(false);
    expect(isStaffMember('1', '90', { ...facts, suspended: true })).toBe(true);
    expect(isStaffMember('1', '40', { ...facts, roleIds: ['1'] })).toBe(false);
  });
});
