import { randomBytes } from 'node:crypto';

import type {
  BotPart,
  CommandContext,
  ComponentContext,
  MessageLine,
  MessageSpec,
  Person,
  SelectSpec,
} from '@empirecommunity/bot-contracts';
import type {
  Chosen,
  JoinQueue,
  RoleService,
  RoleSetup,
  RolesPatch,
  RolesView,
  RoleWarning,
  ShownPanel,
} from '@empirecommunity/bot-domain';

import {
  ACCOUNT_AGE_DAYS,
  MAX_JOIN_ROLES,
  MAX_PANEL_BUTTONS,
  MAX_PANEL_ROLES,
  MAX_PANELS,
  rolesManifest,
} from './index.js';

/** The settings screen, the verification button and what happens when members and roles change. */

/** Kept short so that the screen stays within one message. */
const MAX_WARNINGS = 4;
const MAX_PERMISSIONS_NAMED = 3;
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

// The menu of a panel: one role at a time, so that choosing it again takes it off.
const menuOf = ({ panel, roles }: ShownPanel, action: 'chosen' | 'mine'): SelectSpec => ({
  action,
  shortId: panel.id,
  placeholderKey: 'roles.panel.pick',
  kind: 'string',
  options: roles.map(({ roleId, name }) => ({ value: roleId, label: name })),
});

const offering = ({ panel, roles }: ShownPanel) => ({
  key: `roles.panel.${panel.exclusive ? 'one' : 'any'}`,
  lines: roles.map(({ roleId }) => ({ key: 'roles.panel.role', params: { role: roleId } })),
});

/** The message the bot posts for a panel. */
export function panelMessage(shown: ShownPanel): MessageSpec {
  const { panel, roles } = shown;
  if (panel.menu || roles.length > MAX_PANEL_BUTTONS) return { ...offering(shown), selects: [menuOf(shown, 'chosen')] };
  return {
    ...offering(shown),
    buttons: roles.map(({ roleId, name }) => ({
      action: 'choose',
      shortId: `${panel.id}-${roleId}`,
      labelKey: 'roles.panel.button',
      params: { name },
    })),
  };
}

export interface RoleServices {
  readonly roles: Pick<RoleService, 'verify' | 'choose' | 'atLimit'>;
  readonly setup: RoleSetup;
  readonly joins: JoinQueue;
}

type Staffed = CommandContext | ComponentContext;

const viewerOf = ({ actor, interaction }: Staffed) => ({ userId: actor.userId, roleIds: interaction.actorRoleIds });

const answered = (outcome: Chosen, roleId: string) =>
  outcome.ok ? { key: `roles.pick.${outcome.change}`, params: { role: roleId } } : { key: outcome.reasonKey };

const chosenBy = ({ guildId, channelId, actor, interaction }: ComponentContext) => ({
  guildId,
  userId: actor.userId,
  channelId,
  interaction,
});

function memberComponents({ roles, setup }: RoleServices): NonNullable<BotPart['components']> {
  const panelOf = async (context: ComponentContext, panelId: string) =>
    (await setup.panels(context.guildId, viewerOf(context))).find(({ panel }) => panel.id === panelId);
  const own = (shown: ShownPanel): MessageSpec => ({ ...offering(shown), selects: [menuOf(shown, 'mine')] });
  const personOf = ({ guildId, actor }: ComponentContext): Person => ({ guildId, userId: actor.userId });
  // Before anything is read for a menu.
  const tooMany = (context: ComponentContext) => context.reply({ key: 'roles.pick.limit' });

  return {
    choose: async (context) => {
      const [panelId = '', roleId = ''] = context.shortId.split('-');
      const outcome = await roles.choose({ ...chosenBy(context), panelId, roleId, messageId: context.messageId });
      await context.reply(answered(outcome, roleId));
    },
    chosen: async (context) => {
      if (roles.atLimit(personOf(context))) return tooMany(context);
      const [roleId = ''] = context.values;
      const panelId = context.shortId;
      const outcome = await roles.choose({ ...chosenBy(context), panelId, roleId, messageId: context.messageId });
      // Never an older message.
      const found = await setup.posted(context.guildId, panelId);
      const shown = found?.messageId === context.messageId ? found : undefined;
      if (outcome.ok) {
        // Drawn again, or Discord would keep the choice and send nothing when it is made again.
        if (shown) await context.update(panelMessage(shown));
        return context.reply(answered(outcome, roleId));
      }
      // A refusal leaves the posted message as it is: the menu to choose from again comes with the answer.
      await context.reply({ ...answered(outcome, roleId), ...(shown && { selects: [menuOf(shown, 'mine')] }) });
    },
    pick: async (context) => {
      const shown = await panelOf(context, context.values[0] ?? '');
      if (!shown) return context.reply({ key: 'errors.role_not_offered' });
      await context.update(own(shown));
    },
    mine: async (context) => {
      if (roles.atLimit(personOf(context))) return tooMany(context);
      const [roleId = ''] = context.values;
      const panelId = context.shortId;
      const shown = await panelOf(context, panelId);
      if (!shown) return context.reply({ key: 'errors.role_not_offered' });
      const outcome = await roles.choose({ ...chosenBy(context), panelId, roleId });
      await context.update(own(shown));
      await context.reply(answered(outcome, roleId));
    },
  };
}

/** `/roles pick`: the menu of the only panel, or first which panel. */
async function pickReply({ setup }: RoleServices, context: CommandContext): Promise<void> {
  const panels = await setup.panels(context.guildId, viewerOf(context));
  const [first] = panels;
  if (!first) return context.reply({ key: 'roles.pick.none' });
  if (panels.length === 1) return context.reply({ ...offering(first), selects: [menuOf(first, 'mine')] });
  await context.reply({
    key: 'roles.pick.which',
    selects: [
      {
        action: 'pick',
        shortId: 'p',
        placeholderKey: 'roles.pick.panel',
        kind: 'string',
        options: panels.map(({ panel, roles }) => ({
          value: panel.id,
          label: roles.map(({ name }) => name).join(', '),
        })),
      },
    ],
  });
}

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

function selects({ revision, settings, roleIds, channelIds }: RolesView): SelectSpec[] {
  const shortId = String(revision);
  const { minAccountAgeDays } = settings;
  // What was deleted or hidden cannot be shown as chosen: Discord refuses the whole message.
  const among = (known: readonly string[], ...ids: (string | null)[]) =>
    ids.filter((id): id is string => id !== null && known.includes(id));
  const pick = (action: string, placeholder: string) => ({
    action,
    shortId,
    placeholderKey: `roles.settings.pick.${placeholder}`,
    min: 0,
  });
  return [
    { ...pick('join', 'join'), kind: 'role', max: MAX_JOIN_ROLES, selected: among(roleIds, ...settings.joinRoleIds) },
    { ...pick('role', 'verifyRole'), kind: 'role', selected: among(roleIds, settings.verificationRoleId) },
    {
      ...pick('channel', 'channel'),
      kind: 'channel',
      channelTypes: POSTABLE,
      selected: among(channelIds, settings.verificationChannelId),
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
      { action: 'panels', shortId, labelKey: 'roles.settings.panelsButton' },
    ],
  };
}

type Panel = RolesView['settings']['panels'][number];

const sameRoles = (one: readonly string[], other: readonly string[]) =>
  one.length === other.length && one.every((id) => other.includes(id));

// Whether a panel was saved with something that its message does not show yet.
function postedState(panel: Panel, { settings, roleIds }: RolesView): 'notPosted' | 'posted' | 'changed' {
  const posted = settings.postedPanels[panel.id];
  if (!posted) return 'notPosted';
  // A role deleted since cannot be posted.
  const offered = panel.roleIds.filter((id) => roleIds.includes(id));
  const same = posted.exclusive === panel.exclusive && posted.menu === panel.menu;
  return same && sameRoles(posted.roleIds, offered) ? 'posted' : 'changed';
}

/** The panels, and what one of them offers and where. The one named, or the first. */
export function panelScreen(view: RolesView, chosen?: string): MessageSpec {
  const { revision, settings, roleIds, channelIds, opens, warnings } = view;
  const { panels } = settings;
  const panel = panels.find(({ id }) => id === chosen) ?? panels[0];
  const created = { action: 'panel-new', shortId: String(revision), labelKey: 'roles.settings.panel.new' } as const;
  const back = { action: 'back', shortId: 'back', labelKey: 'roles.settings.back' } as const;
  if (!panel) return { key: 'roles.settings.panel.none', buttons: [created, back] };

  const shortId = `${panel.id}-${revision}`;
  const offered = (roleId: string) => panel.roleIds.includes(roleId);
  const opened = opens.filter(({ roleId }) => offered(roleId));
  const above = warnings.filter((warning) => warning.code === 'roleAbove' && offered(warning.roleId));
  const state = postedState(panel, view);
  const toggle = (action: string, label: string) => ({ action, shortId, labelKey: `roles.settings.panel.${label}` });
  return {
    key: 'roles.settings.panel.screen',
    params: { number: panels.indexOf(panel) + 1 },
    lines: [
      panel.channelId === null ? line('panel.noChannel') : line(`panel.${state}`, { channel: panel.channelId }),
      ...panel.roleIds.map((role) => line('panel.role', { role })),
      line(`panel.${panel.menu || panel.roleIds.length > MAX_PANEL_BUTTONS ? 'asMenu' : 'asButtons'}`),
      line(`panel.${panel.exclusive ? 'one' : 'any'}`),
      ...opened.slice(0, MAX_OPENS).map(({ roleId, channelId }) => line('opens', { role: roleId, channel: channelId })),
      ...(opened.length > MAX_OPENS ? [line('moreOpens', { count: opened.length - MAX_OPENS })] : []),
      ...above.slice(0, MAX_WARNINGS).map(warningLine),
      line('panel.help'),
    ],
    selects: [
      {
        action: 'panel-list',
        shortId: String(revision),
        placeholderKey: 'roles.settings.panel.pick',
        kind: 'string',
        options: panels.map((one, at) => ({
          value: one.id,
          labelKey: `roles.settings.panel.${postedState(one, view) === 'changed' ? 'optionChanged' : 'option'}`,
          params: { number: at + 1, length: one.roleIds.length },
          selected: one.id === panel.id,
        })),
      },
      {
        action: 'panel-roles',
        shortId,
        placeholderKey: 'roles.settings.panel.pickRoles',
        min: 0,
        max: MAX_PANEL_ROLES,
        kind: 'role',
        // What was deleted cannot be shown as chosen: Discord refuses the whole message.
        selected: panel.roleIds.filter((id) => roleIds.includes(id)),
      },
      {
        action: 'panel-channel',
        shortId,
        placeholderKey: 'roles.settings.panel.pickChannel',
        min: 0,
        kind: 'channel',
        channelTypes: POSTABLE,
        selected: panel.channelId !== null && channelIds.includes(panel.channelId) ? [panel.channelId] : [],
      },
    ],
    buttons: [
      toggle('panel-menu', panel.menu ? 'useButtons' : 'useMenu'),
      toggle('panel-one', panel.exclusive ? 'allowSeveral' : 'allowOne'),
      { ...toggle('panel-post', 'post'), style: 'primary' as const },
      { ...toggle('panel-delete', 'delete'), style: 'danger' as const },
      created,
      back,
    ],
  };
}

// A refusal as lines of a screen: the permissions it names each take their own.
function refusalOf({ reasonKey, params }: Extract<Chosen, { ok: false }>): MessageLine[] {
  const named = String(params?.['permissions'] ?? '').split(',').filter(Boolean);
  return [
    { key: reasonKey, ...(params && { params }) },
    ...named.slice(0, MAX_PERMISSIONS_NAMED).map((name) => ({ key: `roles.permission.${name}` })),
  ];
}

/** What was refused is a line of the screen, not a second reply. `panelId` draws the screen of the panels. */
async function redraw(
  context: ComponentContext,
  { setup }: RoleServices,
  refusal: readonly MessageLine[] = [],
  panelId?: string,
): Promise<void> {
  const view = await setup.view(askingOf(context));
  if (!view.ok) return context.reply({ key: view.reasonKey });
  const screen = panelId === undefined ? screenOf(view) : panelScreen(view, panelId);
  await context.update(refusal.length > 0 ? { ...screen, lines: [...(screen.lines ?? []), ...refusal] } : screen);
}

interface Waiting {
  readonly userId: string;
  readonly guildId: string;
  readonly revision: number;
  readonly patch: RolesPatch;
  readonly panelId: string | undefined;
}

function components(services: RoleServices): NonNullable<BotPart['components']> {
  const waiting = new Map<string, Waiting>();

  // The screen then shows what is stored; a refusal is said beside it.
  const save = async (
    context: ComponentContext,
    revision: number,
    patch: RolesPatch,
    confirmed = false,
    panelId?: string,
  ) => {
    const asking = askingOf(context);
    const outcome = await services.setup.save({ ...asking, revision, patch, confirmed });
    if (!outcome.ok && outcome.reasonKey === 'errors.confirm_role_settings') {
      const token = randomBytes(12).toString('base64url');
      waiting.set(token, { userId: context.actor.userId, guildId: context.guildId, revision, patch, panelId });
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
    await redraw(context, services, outcome.ok ? [] : refusalOf(outcome), panelId);
  };

  // A change of one panel, over the panels as they were when the screen was drawn: an older one is refused.
  const edit = async (context: ComponentContext, patch: (panel: Panel) => Panel | null) => {
    const [panelId = '', revision] = context.shortId.split('-');
    const view = await services.setup.view(askingOf(context));
    if (!view.ok) return context.reply({ key: view.reasonKey });
    const panels = view.settings.panels.flatMap((panel) => {
      const next = panel.id === panelId ? patch(panel) : panel;
      return next ? [next] : [];
    });
    await save(context, Number(revision), { panels }, false, panelId);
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
      await redraw(context, services, outcome.ok ? [] : refusalOf(outcome));
    },
    confirm: async (context) => {
      const found = waiting.get(context.shortId);
      if (!found || found.userId !== context.actor.userId || found.guildId !== context.guildId) {
        return context.reply({ key: 'errors.stale_revision' });
      }
      waiting.delete(context.shortId);
      await save(context, found.revision, found.patch, true, found.panelId);
    },
    back: (context) => redraw(context, services),
    panels: (context) => redraw(context, services, [], ''),
    'panel-list': (context) => redraw(context, services, [], context.values[0] ?? ''),
    'panel-new': async (context) => {
      const view = await services.setup.view(askingOf(context));
      if (!view.ok) return context.reply({ key: view.reasonKey });
      const { panels } = view.settings;
      if (panels.length >= MAX_PANELS) {
        return redraw(context, services, [line('errors.panelLimit')], '');
      }
      const id = randomBytes(4).toString('hex');
      const panel = { id, channelId: null, roleIds: [], menu: false, exclusive: false };
      await save(context, Number(context.shortId), { panels: [...panels, panel] }, false, id);
    },
    'panel-roles': (context) => edit(context, (panel) => ({ ...panel, roleIds: [...context.values] })),
    'panel-channel': (context) => edit(context, (panel) => ({ ...panel, channelId: context.values[0] ?? null })),
    'panel-menu': (context) => edit(context, (panel) => ({ ...panel, menu: !panel.menu })),
    'panel-one': (context) => edit(context, (panel) => ({ ...panel, exclusive: !panel.exclusive })),
    'panel-delete': (context) => edit(context, () => null),
    'panel-post': async (context) => {
      const [panelId = ''] = context.shortId.split('-');
      const outcome = await services.setup.post({ ...askingOf(context), panelId });
      await redraw(context, services, outcome.ok ? [] : refusalOf(outcome), panelId);
    },
  };
}

export const rolesBotPart = (services: RoleServices) =>
  ({
    moduleId: rolesManifest.id,
    commands: {
      'roles.settings': async (context) => {
        const view = await services.setup.view(askingOf(context));
        await context.reply(view.ok ? screenOf(view) : { key: view.reasonKey });
      },
      'roles.pick': (context) => pickReply(services, context),
      'roles.verify': async (context) => {
        const { guildId, channelId, actor, interaction } = context;
        const outcome = await services.roles.verify({ guildId, userId: actor.userId, channelId, interaction });
        if (outcome.ok) return context.reply({ key: 'roles.verify.done' });
        await context.reply({ key: outcome.reasonKey, ...(outcome.params && { params: outcome.params }) });
      },
    },
    components: { ...components(services), ...memberComponents(services) },
    members: {
      arrived: (guildId, arrivals) => services.joins.arrived(guildId, arrivals),
      rolesChanged: (guildId) => services.setup.rolesChanged(guildId),
      stop: () => services.joins.stop(),
    },
  }) satisfies BotPart;
