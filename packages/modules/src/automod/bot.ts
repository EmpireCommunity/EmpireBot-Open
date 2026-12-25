import { randomBytes } from 'node:crypto';

import type {
  BotPart,
  CommandContext,
  ComponentContext,
  MessageHandler,
  MessageLine,
  MessageSpec,
  SelectSpec,
} from '@empirecommunity/bot-contracts';
import {
  type AutomodPatch,
  type AutomodSetup,
  type AutomodView,
  type CountingRule,
  FLOOD_LEVELS,
  REPEATED_LEVELS,
} from '@empirecommunity/bot-domain';

import { automodManifest, BAN_CHOICES, LEVELS, MAX_EXEMPT, MUTE_CHOICES } from './index.js';

/** The settings screens: one to start from, and one a rule, so that each fits one message. */

/** Kept short so that a screen stays within one message. */
const MAX_NAMED = 8;
/** Changes that wait for a yes: too long for a custom id. In memory, so a restart asks for the choice again. */
const MAX_WAITING = 1000;
/** A yes is good this long: the quiet day of a bait is not asked again with it. */
const CONFIRM_MS = 10 * 60_000;
/** Text channels: the only kind a bait can be. */
const BAIT_TYPES = [0];
/** Text, voice, category, announcement, stage, forum and media. */
const EXEMPT_TYPES = [0, 2, 4, 5, 13, 15, 16];

const SECTIONS = ['flood', 'repeated', 'bait', 'exempt'] as const;
type Section = (typeof SECTIONS)[number] | 'home';
const LEVELS_OF = { flood: FLOOD_LEVELS, repeated: REPEATED_LEVELS } as const;

export interface AutomodServices {
  readonly setup: AutomodSetup;
  readonly messages: MessageHandler;
  readonly now?: () => number;
}

type Staffed = CommandContext | ComponentContext;

const askingOf = ({ guildId, channelId, actor, interaction }: Staffed) => ({
  guildId,
  staff: { actor, interaction, ...(channelId !== null && { channelId }) },
});

const line = (key: string, params?: Record<string, string | number>): MessageLine => ({
  key: `automod.settings.${key}`,
  ...(params && { params }),
});

const named = (key: 'role' | 'channel', ids: readonly string[], title: string): MessageLine[] => [
  line(title, { count: ids.length }),
  ...ids.slice(0, MAX_NAMED).map((id) => line(`named.${key}`, { id })),
  ...(ids.length > MAX_NAMED ? [line('named.more', { count: ids.length - MAX_NAMED })] : []),
];

function ruleLines(name: 'flood' | 'repeated', { level, action, mute }: CountingRule): MessageLine[] {
  if (level === 'off') return [line(`${name}.off`)];
  const does = action === 'mute' ? `does.mute_${mute}` : 'does.delete';
  return [line(`${name}.on`, LEVELS_OF[name][level]), line(does)];
}

function baitLines({ settings, bansStopped }: AutomodView): MessageLine[] {
  const { channelId, action, mute, ban } = settings.bait;
  if (channelId === null) return [line('bait.off')];
  return [
    line('bait.on', { id: channelId }),
    line(action === 'ban' ? `does.ban_${ban}` : `does.mute_${mute}`),
    ...(bansStopped ? [line('bansStopped')] : []),
  ];
}

// What is missing for the rules to do what they say.
function missingLines(view: AutomodView): MessageLine[] {
  const { moderationOn, messageContent, missingPermissions, hiddenChannelIds } = view;
  return [
    ...(moderationOn ? [] : [line('needsModeration')]),
    ...(messageContent ? [] : [line('noContent')]),
    ...(missingPermissions.length > 0 ? [line('missingPermissions')] : []),
    ...missingPermissions.map((name) => line(`permission.${name}`)),
    ...(hiddenChannelIds.length > 0 ? named('channel', hiddenChannelIds, 'hidden') : []),
  ];
}

const home = { action: 'home', shortId: 'home', labelKey: 'automod.settings.back' } as const;
const resume = { action: 'resume', shortId: 'resume', labelKey: 'automod.settings.resume', style: 'danger' } as const;

const pick = (action: string, shortId: string) => ({ action, shortId, placeholderKey: `automod.settings.pick.${action}` });

const choices = (action: string, shortId: string, values: readonly string[], chosen: string, prefix: string) => ({
  ...pick(action, shortId),
  kind: 'string' as const,
  options: values.map((value) => ({
    value,
    labelKey: `automod.settings.${prefix}.${value}`,
    selected: value === chosen,
  })),
});

function homeScreen(view: AutomodView): MessageSpec {
  const { settings, staffRoleIds, bansStopped } = view;
  return {
    key: 'automod.settings.screen',
    lines: [
      ...ruleLines('flood', settings.flood),
      ...ruleLines('repeated', settings.repeated),
      ...baitLines(view),
      line('exempt', { roles: settings.exemptRoleIds.length, channels: settings.exemptChannelIds.length }),
      ...(staffRoleIds.length > 0 ? named('role', staffRoleIds, 'staffExempt') : []),
      ...missingLines(view),
    ],
    selects: [
      {
        ...pick('section', 'home'),
        kind: 'string',
        options: SECTIONS.map((value) => ({ value, labelKey: `automod.settings.section.${value}` })),
      },
    ],
    ...(bansStopped && { buttons: [resume] }),
  };
}

function ruleScreen(view: AutomodView, name: 'flood' | 'repeated'): MessageSpec {
  const rule = view.settings[name];
  const shortId = `${name}-${view.revision}`;
  const levels: SelectSpec = {
    ...pick('level', shortId),
    kind: 'string',
    options: LEVELS.map((value) => ({
      value,
      labelKey: `automod.settings.level.${value}`,
      ...(value !== 'off' && { params: LEVELS_OF[name][value] }),
      selected: value === rule.level,
    })),
  };
  return {
    key: `automod.settings.section.${name}`,
    lines: [...ruleLines(name, rule), ...(name === 'repeated' && !view.messageContent ? [line('noContent')] : [])],
    selects: [
      levels,
      choices('action', shortId, ['delete', 'mute'], rule.action, 'action'),
      choices('time', shortId, MUTE_CHOICES, rule.mute, 'time'),
    ],
    buttons: [home],
  };
}

function baitScreen(view: AutomodView): MessageSpec {
  const { action, mute, ban } = view.settings.bait;
  const shortId = `bait-${view.revision}`;
  return {
    key: 'automod.settings.section.bait',
    lines: [...baitLines(view), line('bait.notice')],
    selects: [
      {
        ...pick('channel', shortId),
        kind: 'channel',
        channelTypes: BAIT_TYPES,
        min: 0,
        // What was deleted or hidden cannot be shown as chosen: Discord refuses the whole message.
        selected: view.baitShown === null ? [] : [view.baitShown],
      },
      choices('action', shortId, ['mute', 'ban'], action, 'action'),
      choices('time', shortId, MUTE_CHOICES, mute, 'time'),
      choices('ban', shortId, BAN_CHOICES, ban, 'time'),
    ],
    buttons: view.bansStopped ? [home, resume] : [home],
  };
}

function exemptScreen(view: AutomodView): MessageSpec {
  const { settings, roleIds, channelIds } = view;
  const shortId = `exempt-${view.revision}`;
  const many = { min: 0, max: MAX_EXEMPT };
  return {
    key: 'automod.settings.section.exempt',
    lines: [line('exempt', { roles: settings.exemptRoleIds.length, channels: settings.exemptChannelIds.length })],
    selects: [
      {
        ...pick('roles', shortId),
        ...many,
        kind: 'role',
        selected: settings.exemptRoleIds.filter((id) => roleIds.includes(id)),
      },
      {
        ...pick('channels', shortId),
        ...many,
        kind: 'channel',
        channelTypes: EXEMPT_TYPES,
        selected: settings.exemptChannelIds.filter((id) => channelIds.includes(id)),
      },
    ],
    buttons: [home],
  };
}

export function screenOf(view: AutomodView, section: Section = 'home'): MessageSpec {
  if (section === 'flood' || section === 'repeated') return ruleScreen(view, section);
  if (section === 'bait') return baitScreen(view);
  return section === 'exempt' ? exemptScreen(view) : homeScreen(view);
}

// The custom id says which screen and the revision it was drawn from: a change over an older one is refused.
function read(shortId: string): { section: Section; revision: number } {
  const [name, revision] = shortId.split('-');
  return { section: SECTIONS.find((one) => one === name) ?? 'home', revision: Number(revision) };
}

/** What was refused is a line of the screen, not a second reply. */
async function redraw(
  context: ComponentContext,
  { setup }: AutomodServices,
  section: Section,
  refusal?: MessageLine,
): Promise<void> {
  const view = await setup.view(askingOf(context));
  if (!view.ok) return context.reply({ key: view.reasonKey });
  const screen = screenOf(view, section);
  await context.update(refusal ? { ...screen, lines: [...(screen.lines ?? []), refusal] } : screen);
}

/** The refusals that a yes overrides. */
const CONFIRMABLE = ['automod.settings.errors.confirm_bait', 'errors.confirm_role_settings'];

interface Waiting {
  readonly userId: string;
  readonly guildId: string;
  readonly section: Section;
  readonly revision: number;
  readonly patch: AutomodPatch;
  readonly at: number;
}

function components(services: AutomodServices): NonNullable<BotPart['components']> {
  const waiting = new Map<string, Waiting>();
  const { now = Date.now } = services;

  const save = async (
    context: ComponentContext,
    change: Pick<Waiting, 'section' | 'revision' | 'patch'>,
    confirmed = false,
  ) => {
    const { section, revision, patch } = change;
    const outcome = await services.setup.save({ ...askingOf(context), revision, patch, confirmed });
    if (outcome.ok) return redraw(context, services, section);
    const refusal = { key: outcome.reasonKey, ...(outcome.params && { params: outcome.params }) };
    if (confirmed || !CONFIRMABLE.includes(outcome.reasonKey)) return redraw(context, services, section, refusal);
    const token = randomBytes(12).toString('base64url');
    waiting.set(token, { userId: context.actor.userId, guildId: context.guildId, ...change, at: now() });
    const [oldest] = waiting.keys();
    if (waiting.size > MAX_WAITING && oldest !== undefined) waiting.delete(oldest);
    await context.update({
      ...refusal,
      buttons: [{ action: 'confirm', shortId: token, labelKey: 'automod.settings.confirm', style: 'danger' }, home],
    });
  };

  const picked =
    (patchOf: (section: Section, values: readonly string[]) => AutomodPatch) =>
    (context: ComponentContext): Promise<void> => {
      const { section, revision } = read(context.shortId);
      return save(context, { section, revision, patch: patchOf(section, context.values) });
    };
  // The schema refuses a value no option has, so it is passed on as it came.
  const ofRule = (section: Section, change: Record<string, string>) =>
    ({ [section]: change }) as AutomodPatch;

  return {
    section: (context) => redraw(context, services, read(context.values[0] ?? 'home').section),
    home: (context) => redraw(context, services, 'home'),
    level: picked((section, [level = '']) => ofRule(section, { level })),
    action: picked((section, [action = '']) => ofRule(section, { action })),
    time: picked((section, [mute = '']) => ofRule(section, { mute })),
    ban: picked((section, [ban = '']) => ofRule(section, { ban })),
    channel: picked((_, [channelId = null]) => ({ bait: { channelId } })),
    roles: picked((_, exemptRoleIds) => ({ exemptRoleIds })),
    channels: picked((_, exemptChannelIds) => ({ exemptChannelIds })),
    resume: async (context) => {
      const outcome = await services.setup.resumeBans(askingOf(context));
      await redraw(context, services, 'bait', outcome.ok ? undefined : { key: outcome.reasonKey });
    },
    confirm: async (context) => {
      const found = waiting.get(context.shortId);
      const theirs = found?.userId === context.actor.userId && found.guildId === context.guildId;
      if (!found || !theirs || now() - found.at > CONFIRM_MS) {
        return context.reply({ key: 'errors.stale_revision' });
      }
      waiting.delete(context.shortId);
      await save(context, found, true);
    },
  };
}

export const automodBotPart = (services: AutomodServices) =>
  ({
    moduleId: automodManifest.id,
    commands: {
      'automod.settings': async (context) => {
        const view = await services.setup.view(askingOf(context));
        await context.reply(view.ok ? screenOf(view) : { key: view.reasonKey });
      },
    },
    components: components(services),
    messages: services.messages,
  }) satisfies BotPart;
