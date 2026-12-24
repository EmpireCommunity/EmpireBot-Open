import { type ModuleManifest, NO_MEMBER_DATA } from '@empirecommunity/bot-contracts';
import { z } from 'zod';

/**
 * A module whose settings take roles out of a control, as automod's exempt roles will (`settings.powerRoles`), and that
 * also lets members pick a role (`settings.selfRoles`).
 */
export const exemptingManifest = {
  id: 'guard',
  data: NO_MEMBER_DATA,
  capabilities: [{ key: 'guard.configure', sensitive: true }],
  settings: {
    version: 1,
    schema: z.strictObject({ exemptRoleIds: z.array(z.string()), pickRoleIds: z.array(z.string()).default([]) }),
    defaults: { exemptRoleIds: [], pickRoleIds: [] },
    upgrade: (data: unknown) => data,
    capability: 'guard.configure',
    powerRoles: ['exemptRoleIds'],
    selfRoles: { pickRoleIds: 'panel' },
  },
} satisfies ModuleManifest;
