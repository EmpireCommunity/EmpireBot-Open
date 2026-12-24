import { randomBytes } from 'node:crypto';

import type {
  BotPart,
  CommandContext,
  ComponentContext,
  MessageLine,
  MessageSpec,
  SelectSpec,
} from '@empirecommunity/bot-contracts';
import type { JoinQueue, RoleService, RoleSetup, RolesPatch, RolesView, RoleWarning } from '@empirecommunity/bot-domain';

import { ACCOUNT_AGE_DAYS, MAX_JOIN_ROLES, rolesManifest } from './index.js';

/** The settings screen, the verification button and what happens when members and roles change. */

/** Kept short so that the screen stays within one message. */
const MAX_WARNINGS = 4;
const MAX_OPENS = 5;
/** Changes that wait for a yes: too long for a custom id. In memory, so a restart asks for the choice again. */
const MAX_WAITING = 1000;
/** Text and announcement channels: where a message with a button can be posted. */
const POSTABLE = [0, 5];

/** The message the bot posts: whoever presses its button asks for the verification role. */
export const verificationMessage: MessageSpec = {
  key: 'roles.verification.message',
  buttons: [{ action: 'verify', shortId: 'v', labelKey: 'roles.verification.button', style: 'success' }],
};

export interface RoleServices {
  readonly roles: Pick<RoleService, 'verify'>;
  readonly setup: RoleSetup;
  readonly joins: JoinQueue;
}

type Staffed = CommandContext | ComponentContext;

const askingOf = ({ guildId, channelId, actor, interaction }: Staffed) => ({
  guildId,
  staff: { actor, interaction, ...(channelId !== null && { channelId }) },
});

const line = (key: string, params?: Record<string, string | number>): MessageLine => ({
  key: `roles.settings.${key}`,
  ...(params && { params }),
});

const warningLine = (warning: RoleWarning) =>
  line(`warnings.${warning.code}`, 'roleId' in warning ? { role: warning.roleId } : undefined);

function settingLines({ settings, warnings, opens }: RolesView): MessageLine[] {
  const { joinRoleIds, verificationRoleId, verificationChannelId, verificationMessageId } = settings;
  const shown = warnings.slice(0, MAX_WARNINGS);
  return [
    ...(joinRoleIds.length === 0 ? [line('noJoinRole')] : joinRoleIds.map((role) => line('joinRole', { role }))),
    verificationRoleId === null ? line('noVerifyRole') : line('verifyRole', { role: verificationRoleId }),
    ...(verificationChannelId === null
      ? []
      : [line(verificationMessageId === null ? 'notPosted' : 'posted', { channel: verificationChannelId })]),
    line(`raid.${settings.raidPause ? 'on' : 'off'}`),
    ...opens.slice(0, MAX_OPENS).map(({ roleId, channelId }) => line('opens', { role: roleId, channel: channelId })),
    ...(opens.length > MAX_OPENS ? [line('moreOpens', { count: opens.length - MAX_OPENS })] : []),
    ...shown.map(warningLine),
    ...(warnings.length > shown.length ? [line('moreWarnings', { count: warnings.length - shown.length })] : []),
    line('native'),
  ];
}

function selects({ revision, settings }: RolesView): SelectSpec[] {
  const shortId = String(revision);
  const { joinRoleIds, verificationRoleId, verificationChannelId, minAccountAgeDays } = settings;
  const pick = (action: string, placeholder: string) => ({
    action,
    shortId,
    placeholderKey: `roles.settings.pick.${placeholder}`,
    min: 0,
  });
  return [
    { ...pick('join', 'join'), kind: 'role', max: MAX_JOIN_ROLES, selected: joinRoleIds },
    { ...pick('role', 'verifyRole'), kind: 'role', selected: verificationRoleId ? [verificationRoleId] : [] },
    {
      ...pick('channel', 'channel'),
      kind: 'channel',
      channelTypes: POSTABLE,
      selected: verificationChannelId ? [verificationChannelId] : [],
    },
    {
      ...pick('age', 'age'),
      min: 1,
      kind: 'string',
      options: ACCOUNT_AGE_DAYS.map((days) => ({
        value: String(days),
        labelKey: `roles.settings.age.${days}`,
        selected: days === minAccountAgeDays,
      })),
    },
  ];
}

export function screenOf(view: RolesView): MessageSpec {
  const shortId = String(view.revision);
  return {
    key: 'roles.settings.screen',
    lines: settingLines(view),
    selects: selects(view),
    buttons: [
      {
        action: 'raid',
        shortId: `${view.settings.raidPause ? 'off' : 'on'}-${shortId}`,
        labelKey: `roles.settings.raidButton.${view.settings.raidPause ? 'off' : 'on'}`,
      },
      { action: 'post', shortId, labelKey: 'roles.settings.postButton', style: 'primary' },
    ],
  };
}

// A role or channel that was deleted cannot be shown as chosen: Discord refuses the whole message.
const existing = (view: RolesView): RolesView => {
  const roles = new Set(view.roleIds);
  const channels = new Set(view.channelIds);
  const { settings } = view;
  const kept = (id: string | null, known: Set<string>) => (id !== null && known.has(id) ? id : null);
  return {
    ...view,
    settings: {
      ...settings,
      joinRoleIds: settings.joinRoleIds.filter((id) => roles.has(id)),
      verificationRoleId: kept(settings.verificationRoleId, roles),
      verificationChannelId: kept(settings.verificationChannelId, channels),
    },
  };
};

async function redraw(context: ComponentContext, { setup }: RoleServices): Promise<void> {
  const view = await setup.view(askingOf(context));
  if (!view.ok) return context.reply({ key: view.reasonKey });
  await context.update(screenOf(existing(view)));
}

interface Waiting {
  readonly userId: string;
  readonly guildId: string;
  readonly revision: number;
  readonly patch: RolesPatch;
}

function components(services: RoleServices): NonNullable<BotPart['components']> {
  const waiting = new Map<string, Waiting>();

  // The screen then shows what is stored; a refusal is said beside it.
  const save = async (context: ComponentContext, revision: number, patch: RolesPatch, confirmed = false) => {
    const asking = askingOf(context);
    const outcome = await services.setup.save({ ...asking, revision, patch, confirmed });
    if (!outcome.ok && outcome.reasonKey === 'errors.confirm_role_settings') {
      const token = randomBytes(12).toString('base64url');
      waiting.set(token, { userId: context.actor.userId, guildId: context.guildId, revision, patch });
      const [oldest] = waiting.keys();
      if (waiting.size > MAX_WAITING && oldest !== undefined) waiting.delete(oldest);
      return context.update({
        key: outcome.reasonKey,
        ...(outcome.params && { params: outcome.params }),
        buttons: [
          { action: 'confirm', shortId: token, labelKey: 'roles.settings.confirm', style: 'danger' },
          { action: 'back', shortId: 'back', labelKey: 'roles.settings.back' },
        ],
      });
    }
    await redraw(context, services);
    if (!outcome.ok) {
      await context.reply({ key: outcome.reasonKey, ...(outcome.params && { params: outcome.params }) });
    }
  };

  // The revision the screen was drawn from: a change made over an older one is refused.
  const picked =
    (patchOf: (values: readonly string[]) => RolesPatch) =>
    (context: ComponentContext): Promise<void> =>
      save(context, Number(context.shortId), patchOf(context.values));

  return {
    verify: async (context) => {
      const { guildId, channelId, actor, interaction, messageId } = context;
      const request = { guildId, userId: actor.userId, channelId, interaction, messageId };
      const outcome = await services.roles.verify(request);
      if (outcome.ok) return context.reply({ key: 'roles.verify.done' });
      await context.reply({ key: outcome.reasonKey, ...(outcome.params && { params: outcome.params }) });
    },
    join: picked((joinRoleIds) => ({ joinRoleIds })),
    role: picked(([verificationRoleId = null]) => ({ verificationRoleId })),
    channel: picked(([verificationChannelId = null]) => ({ verificationChannelId })),
    age: async (context) => {
      const days = ACCOUNT_AGE_DAYS.find((value) => String(value) === context.values[0]);
      if (days === undefined) return context.reply({ key: 'errors.invalid_input' });
      await save(context, Number(context.shortId), { minAccountAgeDays: days });
    },
    raid: async (context) => {
      const [turn, revision] = context.shortId.split('-');
      await save(context, Number(revision), { raidPause: turn === 'on' });
    },
    post: async (context) => {
      const outcome = await services.setup.post(askingOf(context));
      await redraw(context, services);
      if (!outcome.ok) await context.reply({ key: outcome.reasonKey });
    },
    confirm: async (context) => {
      const found = waiting.get(context.shortId);
      if (!found || found.userId !== context.actor.userId || found.guildId !== context.guildId) {
        return context.reply({ key: 'errors.stale_revision' });
      }
      waiting.delete(context.shortId);
      await save(context, found.revision, found.patch, true);
    },
    back: (context) => redraw(context, services),
  };
}

export const rolesBotPart = (services: RoleServices) =>
  ({
    moduleId: rolesManifest.id,
    commands: {
      'roles.settings': async (context) => {
        const view = await services.setup.view(askingOf(context));
        await context.reply(view.ok ? screenOf(existing(view)) : { key: view.reasonKey });
      },
      'roles.verify': async (context) => {
        const { guildId, channelId, actor, interaction } = context;
        const outcome = await services.roles.verify({ guildId, userId: actor.userId, channelId, interaction });
        if (outcome.ok) return context.reply({ key: 'roles.verify.done' });
        await context.reply({ key: outcome.reasonKey, ...(outcome.params && { params: outcome.params }) });
      },
    },
    components: components(services),
    members: {
      arrived: (guildId, arrivals) => services.joins.arrived(guildId, arrivals),
      rolesChanged: (guildId) => services.setup.rolesChanged(guildId),
      stop: () => services.joins.stop(),
    },
  }) satisfies BotPart;
