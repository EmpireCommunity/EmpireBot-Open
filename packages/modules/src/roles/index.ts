import { type ModuleManifest, NO_MEMBER_DATA } from '@empirecommunity/bot-contracts';
import { z } from 'zod';

/** Roles that members get by themselves or from staff (docs/contracts/joining-roles.md). Off until staff turn it on. */

export const MAX_JOIN_ROLES = 3;
/** Youngest account that may verify, in days; 0 is none. */
export const ACCOUNT_AGE_DAYS = [0, 1, 7, 30] as const;
export const MAX_PANELS = 10;
export const MAX_PANEL_ROLES = 25;
/** More roles than this are a menu: one row holds five buttons. */
export const MAX_PANEL_BUTTONS = 5;
/** How long a member waits between clicks on a panel or verification button. */
const CLICK_SECONDS = 2;

const snowflake = z.string().regex(/^[0-9]{1,20}$/);
const distinct = (ids: readonly string[]) => new Set(ids).size === ids.length;

const panelRoles = z.array(snowflake).max(MAX_PANEL_ROLES).refine(distinct, 'a role appears twice');

const panel = z.strictObject({
  /** Short, and unique in the server: it is part of the custom ids. */
  id: z.string().regex(/^[a-z0-9]{1,8}$/),
  channelId: snowflake.nullable(),
  roleIds: panelRoles,
  menu: z.boolean(),
  /** One role of the panel at a time. */
  exclusive: z.boolean(),
});

/** The message posted for a panel, and what it offers: members are offered that until it is posted again. */
const posted = z.strictObject({
  messageId: snowflake,
  roleIds: panelRoles,
  exclusive: z.boolean(),
  menu: z.boolean(),
});

// Every part of the settings screen asks again, and changes what it shows.
const SCREEN = { capability: 'roles.configure', command: 'roles.settings', defer: 'update' } as const;

export const rolesSettingsSchema = z
  .strictObject({
    joinRoleIds: z
      .array(snowflake)
      .max(MAX_JOIN_ROLES)
      .refine((ids) => new Set(ids).size === ids.length, 'a role appears twice'),
    verificationRoleId: snowflake.nullable(),
    verificationChannelId: snowflake.nullable().default(null),
    /** The message the bot posted: only a click on it is accepted. */
    verificationMessageId: snowflake.nullable().default(null),
    minAccountAgeDays: z.literal(ACCOUNT_AGE_DAYS).default(0),
    raidPause: z.boolean().default(true),
    /** When the join roles were last chosen: a join found late counts only after this. */
    joinRolesSince: z.iso.datetime().nullable().default(null),
    panels: z
      .array(panel)
      .max(MAX_PANELS)
      .refine((all) => distinct(all.map(({ id }) => id)), 'a panel appears twice')
      .default([]),
    /** By panel id: only a click on the message posted for it is accepted. */
    postedPanels: z.record(z.string(), posted).default({}),
    /** Every role some panel offers, kept beside `panels`: the core checks it as roles that members get by themselves. */
    panelRoleIds: z
      .array(snowflake)
      .max(MAX_PANELS * MAX_PANEL_ROLES)
      .default([]),
  })
  // Otherwise it would be had without the verification.
  .refine(
    ({ joinRoleIds, verificationRoleId }) => !joinRoleIds.includes(verificationRoleId ?? ''),
    'the verification role is no join role',
  )
  .refine(
    ({ verificationRoleId, panelRoleIds }) => !panelRoleIds.includes(verificationRoleId ?? ''),
    'the verification role is in no panel',
  )
  .refine(({ panels, panelRoleIds }) => {
    const offered = new Set(panels.flatMap(({ roleIds }) => roleIds));
    return offered.size === panelRoleIds.length && panelRoleIds.every((id) => offered.has(id));
  }, 'panelRoleIds lists the roles of the panels');

export const rolesManifest = {
  id: 'roles',
  botPermissions: ['ManageRoles', 'ViewChannel', 'SendMessages'],
  capabilities: [
    { key: 'roles.assign', sensitive: true },
    { key: 'roles.configure', sensitive: true },
  ],
  systemOrigins: { 'roles.join': ['roles.assign'], 'roles.expiry': ['roles.assign'] },
  commands: [
    { key: 'roles.settings', capability: 'roles.configure', defer: 'ephemeral', cooldownSeconds: 3 },
    { key: 'roles.verify', public: true, defer: 'ephemeral', cooldownSeconds: 3 },
    { key: 'roles.pick', public: true, defer: 'ephemeral', cooldownSeconds: 3 },
  ],
  components: [
    { action: 'verify', type: 'button', public: true, command: 'roles.verify', defer: 'ephemeral', cooldownSeconds: CLICK_SECONDS },
    // A panel's button, and its menu, which is drawn again so that the same role can be chosen again.
    { action: 'choose', type: 'button', public: true, command: 'roles.pick', defer: 'ephemeral', cooldownSeconds: CLICK_SECONDS },
    // The menu of a posted panel, then of `/roles pick`: the panel, and its role.
    ...(['chosen', 'pick', 'mine'] as const).map((action) => ({
      action,
      type: 'select' as const,
      public: true as const,
      command: 'roles.pick',
      defer: 'update' as const,
      cooldownSeconds: CLICK_SECONDS,
    })),
    ...(['join', 'role', 'channel', 'age'] as const).map((action) => ({ action, type: 'select' as const, ...SCREEN })),
    ...(['raid', 'post', 'confirm', 'back'] as const).map((action) => ({ action, type: 'button' as const, ...SCREEN })),
    // The panels, on a screen of their own.
    ...(['panel-list', 'panel-roles', 'panel-channel'] as const).map((action) => ({
      action,
      type: 'select' as const,
      ...SCREEN,
    })),
    ...(['panels', 'panel-new', 'panel-menu', 'panel-one', 'panel-post', 'panel-delete'] as const).map((action) => ({
      action,
      type: 'button' as const,
      ...SCREEN,
    })),
  ],
  settings: {
    version: 1,
    schema: rolesSettingsSchema,
    defaults: {
      joinRoleIds: [],
      verificationRoleId: null,
      verificationChannelId: null,
      verificationMessageId: null,
      minAccountAgeDays: 0,
      raidPause: true,
      joinRolesSince: null,
      panels: [],
      postedPanels: {},
      panelRoleIds: [],
    },
    upgrade: (data: unknown) => data,
    capability: 'roles.configure',
    // Every key staff choose: the rest are written by the bot.
    announce: ['joinRoleIds', 'verificationRoleId', 'verificationChannelId', 'minAccountAgeDays', 'raidPause', 'panels'],
    selfRoles: { joinRoleIds: 'join', verificationRoleId: 'verification', panelRoleIds: 'panel' },
  },
  // Settings hold role ids, never member ids.
  data: NO_MEMBER_DATA,
} satisfies ModuleManifest;
