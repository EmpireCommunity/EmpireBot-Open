import { createHash, randomBytes } from 'node:crypto';

import type {
  BotPart,
  ComponentContext,
  HandlerContext,
  MessageSpec,
  SelectSpec,
} from '@empirecommunity/bot-contracts';
import {
  type Failure,
  MAX_SELECTION,
  type PermissionEdit,
  type PermissionService,
  type PermissionSubject,
  type SubjectEntry,
  type SubjectType,
} from '@empirecommunity/bot-core';

import { slashPath } from './command-names.js';
import { pageButtons, pageNumber, pageOf, redraw, type Screen, staffOf } from './core-screen.js';

/**
 * The screens of /bot permissions: the list of capabilities and commands, one of them, and the cooldowns of a command.
 * A menu shows what is stored and sends the whole choice back with the revision it showed.
 */

export interface PermissionScreenServices {
  readonly permissions: Pick<PermissionService, 'catalog' | 'view' | 'edit'>;
}

const COOLDOWNS: readonly number[] = [0, 5, 15, 30, 60, 300, 900, 3600];
// Every channel a rule can name: not the threads (10 to 12), which follow their channel and the mirror does not hold.
const RULE_CHANNEL_TYPES: readonly number[] = [0, 2, 4, 5, 13, 15, 16];
const HASH = 12;
// Kind, hash of the key (a key can be longer than a custom id allows), revision and, for the cooldown, its seconds.
const STATE = new RegExp(`^([gc])([A-Za-z0-9_-]{${HASH}})([0-9]{1,10})(?:-([0-9]{1,5}))?$`);

// A waiting time written elsewhere is offered too, so that it can be seen and cleared here.
const offeredCooldowns = (entries: readonly SubjectEntry[]): number[] => {
  const stored = entries.flatMap(({ cooldownSeconds }) => (cooldownSeconds === null ? [] : [cooldownSeconds]));
  return [...new Set([...COOLDOWNS, ...stored])].sort((a, b) => a - b).slice(0, MAX_SELECTION);
};

const hashOf = (key: string) => createHash('sha256').update(key).digest('base64url').slice(0, HASH);
const slashName = (command: string) => `/${slashPath(command).replaceAll('.', ' ')}`;
const nameOf = ({ kind, key }: PermissionSubject) => (kind === 'command' ? slashName(key) : key);
const stateOf = ({ kind, key }: PermissionSubject, revision: number) =>
  `${kind === 'capability' ? 'g' : 'c'}${hashOf(key)}${revision}`;

function subjectOf({ permissions }: PermissionScreenServices, kind: PermissionSubject['kind'], hash: string) {
  const { capabilities, commands } = permissions.catalog();
  const key = (kind === 'capability' ? capabilities : commands).find((one) => hashOf(one) === hash);
  return key === undefined ? null : { kind, key };
}

function homeScreen({ permissions }: PermissionScreenServices, page = 0): Screen {
  const { capabilities, commands } = permissions.catalog();
  const list = (action: string, keys: readonly string[], label: (key: string) => string): SelectSpec[] => {
    const shown = pageOf(keys, page);
    if (shown.length === 0) return [];
    const options = shown.map((key) => ({ value: hashOf(key), label: label(key) }));
    const placeholderKey = `core.permissions.pick.${action}`;
    return [{ kind: 'string', action: `perm-${action}`, shortId: String(page), placeholderKey, options }];
  };
  return {
    ok: true,
    screen: {
      key: 'core.permissions.home',
      selects: [...list('capability', capabilities, (key) => key), ...list('command', commands, slashName)],
      buttons: pageButtons('perm-page', Math.max(capabilities.length, commands.length), page),
    },
  };
}

const idsWith = (entries: readonly SubjectEntry[], type: SubjectType, match: (entry: SubjectEntry) => boolean) =>
  entries.filter((entry) => entry.subjectType === type && match(entry)).map(({ subjectId }) => subjectId);

// A menu that could not show all that is chosen would drop the rest: it is disabled instead.
function menu(action: string, state: string, type: SubjectType, ids: readonly string[], label: string): SelectSpec {
  const full = ids.length > MAX_SELECTION;
  return {
    ...(type === 'role' ? { kind: type } : { kind: type, channelTypes: RULE_CHANNEL_TYPES }),
    action,
    shortId: state,
    placeholderKey: `core.permissions.${full ? 'tooMany' : `pick.${label}`}`,
    min: 0,
    max: MAX_SELECTION,
    disabled: full,
    selected: full ? [] : ids,
  };
}

const view = (services: PermissionScreenServices, context: HandlerContext, subject: PermissionSubject) =>
  services.permissions.view({ guildId: context.guildId, staff: staffOf(context), subject });

async function subjectScreen(
  services: PermissionScreenServices,
  context: HandlerContext,
  subject: PermissionSubject,
): Promise<Screen> {
  const current = await view(services, context, subject);
  if (!current.ok) return current;
  const { revision, entries, gone } = current;
  const state = stateOf(subject, revision);
  const command = subject.kind === 'command';
  const effect = (action: string, type: SubjectType, value: 'allow' | 'deny') => {
    const ids = idsWith(entries, type, (entry) => entry.effect === value);
    return menu(action, state, type, ids, `${value}_${type}`);
  };
  const channels = command
    ? [effect('perm-allow-channel', 'channel', 'allow'), effect('perm-deny-channel', 'channel', 'deny')]
    : [];
  const button = (action: string, shortId: string, label: string) => ({ action, shortId, labelKey: label });
  return {
    ok: true,
    screen: {
      key: `core.permissions.${subject.kind}${gone > 0 ? 'Gone' : ''}`,
      params: { name: nameOf(subject), gone },
      selects: [effect('perm-allow', 'role', 'allow'), effect('perm-deny', 'role', 'deny'), ...channels],
      buttons: [
        button('perm-home', 'home', 'core.screen.back'),
        ...(command ? [button('perm-cooldown', state, 'core.permissions.cooldowns')] : []),
        ...(gone > 0 ? [button('perm-clean', state, 'core.permissions.clean')] : []),
      ],
    },
  };
}

async function cooldownScreen(
  services: PermissionScreenServices,
  context: HandlerContext,
  subject: PermissionSubject,
  seconds: number | null,
): Promise<Screen> {
  const current = await view(services, context, subject);
  if (!current.ok) return current;
  const { revision, entries } = current;
  const state = stateOf(subject, revision);
  const times: SelectSpec = {
    kind: 'string',
    action: 'perm-seconds',
    shortId: state,
    placeholderKey: 'core.permissions.pick.seconds',
    options: offeredCooldowns(entries).map((value) => ({
      value: String(value),
      labelKey: 'core.permissions.seconds',
      params: { seconds: value },
      selected: value === seconds,
    })),
  };
  const subjects = (action: string, type: SubjectType) => {
    const ids = idsWith(entries, type, (entry) => entry.cooldownSeconds === seconds);
    return menu(action, `${state}-${seconds}`, type, ids, `cooldown_${type}`);
  };
  const chosen =
    seconds === null ? [] : [subjects('perm-cooldown-role', 'role'), subjects('perm-cooldown-channel', 'channel')];
  return {
    ok: true,
    screen: {
      key: `core.permissions.${seconds === null ? 'cooldown' : 'cooldownFor'}`,
      params: { name: nameOf(subject), seconds: seconds ?? 0 },
      selects: [times, ...chosen],
      buttons: [{ action: 'perm-open', shortId: state, labelKey: 'core.screen.back' }],
    },
  };
}

interface State {
  readonly subject: PermissionSubject;
  readonly revision: number;
  readonly seconds: number | null;
}

// From a custom id, so from outside: the key must be one we have.
function readState(services: PermissionScreenServices, shortId: string): State | null {
  const [, kind, hash, revision, seconds] = STATE.exec(shortId) ?? [];
  if (!hash || !revision) return null;
  const subject = subjectOf(services, kind === 'g' ? 'capability' : 'command', hash);
  if (!subject) return null;
  const chosen = seconds === undefined ? null : Number(seconds);
  return { subject, revision: Number(revision), seconds: chosen };
}

type Component = (context: ComponentContext) => Promise<void>;

// A component of one capability or command: a state that names none we have leads back to the list.
const onSubject =
  (services: PermissionScreenServices, handle: (context: ComponentContext, state: State) => Promise<void>): Component =>
  async (context) => {
    const state = readState(services, context.shortId);
    if (!state) return redraw(context, homeScreen(services), 'errors.unknown_entry');
    await handle(context, state);
  };

type Edit = Parameters<PermissionService['edit']>[0];

/** Changes that wait for a yes: too long for a custom id. In memory, so a restart asks for the choice again. */
const MAX_WAITING = 1000;
type Change = Omit<Edit, 'staff' | 'confirmed'>;
type Waiting = Map<string, { readonly userId: string; readonly change: Change }>;

function ask(waiting: Waiting, context: ComponentContext, change: Change, outcome: Failure) {
  const token = randomBytes(12).toString('base64url');
  waiting.set(token, { userId: context.actor.userId, change });
  const [oldest] = waiting.keys();
  if (waiting.size > MAX_WAITING && oldest !== undefined) waiting.delete(oldest);
  return {
    key: outcome.reasonKey,
    lines: (outcome.held ?? []).map(({ roleId, count }) => ({
      key: 'core.permissions.heldLine',
      params: { role: roleId, count },
    })),
    buttons: [{ action: 'perm-confirm', shortId: token, labelKey: 'core.permissions.confirm', style: 'danger' }],
  } satisfies MessageSpec;
}

// The change that was asked about, once, by who was asked. The revision it was made over still has to stand.
const confirming =
  (services: PermissionScreenServices, waiting: Waiting): Component =>
  async (context) => {
    const found = waiting.get(context.shortId);
    if (!found || found.userId !== context.actor.userId || found.change.guildId !== context.guildId) {
      return context.reply({ key: 'errors.stale_revision' });
    }
    waiting.delete(context.shortId);
    const outcome = await services.permissions.edit({ ...found.change, staff: staffOf(context), confirmed: true });
    if (outcome.ok) return context.update({ key: 'core.permissions.confirmed' });
    await context.update({ key: outcome.reasonKey, ...(outcome.params && { params: outcome.params }) });
  };

// The screen then shows what is stored, which after a stale revision is what someone else wrote.
const editing = (
  services: PermissionScreenServices,
  waiting: Waiting,
  editOf: (context: ComponentContext, state: State) => PermissionEdit | null,
) =>
  onSubject(services, async (context, state) => {
    const edit = editOf(context, state);
    if (!edit) return context.reply({ key: 'errors.invalid_input' });
    const { subject, revision, seconds } = state;
    const { guildId } = context;
    const change = { guildId, revision, subject, edit };
    const outcome = await services.permissions.edit({ ...change, staff: staffOf(context) });
    const screen =
      seconds === null
        ? await subjectScreen(services, context, subject)
        : await cooldownScreen(services, context, subject, seconds);
    const refusal = outcome.ok
      ? null
      : outcome.held
        ? ask(waiting, context, change, outcome)
        : { key: outcome.reasonKey, ...(outcome.params && { params: outcome.params }) };
    await redraw(context, screen, refusal);
    if (outcome.ok && 'list' in edit && outcome.cleared.length > 0) {
      const ids = outcome.cleared.join(', ');
      await context.reply({ key: `core.permissions.cleared.${edit.list}`, params: { ids } });
    }
  });

const effectEdit = (
  services: PermissionScreenServices,
  waiting: Waiting,
  list: SubjectType,
  effect: 'allow' | 'deny',
) => editing(services, waiting, ({ values }) => ({ list, effect, ids: values }));

const cooldownEdit = (services: PermissionScreenServices, waiting: Waiting, list: SubjectType) =>
  editing(services, waiting, ({ values }, { seconds }) =>
    // The writer bounds the value, as it does for any other.
    seconds === null ? null : { list, cooldownSeconds: seconds, ids: values },
  );

const picked = (services: PermissionScreenServices, kind: PermissionSubject['kind']): Component => {
  return async (context) => {
    const subject = subjectOf(services, kind, context.values[0] ?? '');
    if (!subject) return redraw(context, homeScreen(services), 'errors.unknown_entry');
    await redraw(context, await subjectScreen(services, context, subject));
  };
};

export function permissionHandlers(services: PermissionScreenServices): Pick<BotPart, 'commands' | 'components'> {
  const waiting: Waiting = new Map();
  return {
    commands: {
      'core.permissions': async (context) => {
        const screen = homeScreen(services);
        if (screen.ok) await context.reply(screen.screen);
      },
    },
    components: {
      'perm-home': (context) => redraw(context, homeScreen(services)),
      'perm-page': (context) => redraw(context, homeScreen(services, pageNumber(context.shortId))),
      'perm-capability': picked(services, 'capability'),
      'perm-command': picked(services, 'command'),
      'perm-open': onSubject(services, async (context, { subject }) =>
        redraw(context, await subjectScreen(services, context, subject)),
      ),
      'perm-allow': effectEdit(services, waiting, 'role', 'allow'),
      'perm-deny': effectEdit(services, waiting, 'role', 'deny'),
      'perm-allow-channel': effectEdit(services, waiting, 'channel', 'allow'),
      'perm-deny-channel': effectEdit(services, waiting, 'channel', 'deny'),
      'perm-clean': editing(services, waiting, () => ({ removeGone: true })),
      'perm-confirm': confirming(services, waiting),
      'perm-cooldown': onSubject(services, async (context, { subject }) =>
        redraw(context, await cooldownScreen(services, context, subject, null)),
      ),
      'perm-seconds': onSubject(services, async (context, { subject }) => {
        const current = await view(services, context, subject);
        if (!current.ok) return context.reply({ key: current.reasonKey });
        const seconds = offeredCooldowns(current.entries).find((value) => String(value) === context.values[0]);
        if (seconds === undefined) return context.reply({ key: 'errors.invalid_input' });
        await redraw(context, await cooldownScreen(services, context, subject, seconds));
      }),
      'perm-cooldown-role': cooldownEdit(services, waiting, 'role'),
      'perm-cooldown-channel': cooldownEdit(services, waiting, 'channel'),
    },
  };
}
