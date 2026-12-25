import { randomBytes } from 'node:crypto';

import type { AutocompleteChoice, HandlerContext, MessageParams } from '@empirecommunity/bot-contracts';
import { errorSummary, type Locales, type Logger, skipsBlockAndModuleSwitch } from '@empirecommunity/bot-core';
import { toLocale, type Translator } from '@empirecommunity/bot-i18n';
import { type Interaction, RESTJSONErrorCodes } from 'discord.js';

import type { CoreContext } from './core-commands.js';
import type { GatewayPorts } from './ports.js';
import type { Registry } from './registry.js';
import { createRenderer, escapeParams } from './render.js';
import { createResponder, type Responder } from './responder.js';
import { type DeliveredChannel, roleIdsOf, threadParentOf } from './roles.js';
import { findTarget, type HandledInteraction, isHandled, type Target, unknownFields } from './targets.js';

/**
 * The one way from an interaction to a handler (docs/contracts/module.md, "Interaction pipeline"): allow list, block,
 * module enabled, permission, cooldown, input, then the handler. The first refusal ends it.
 */

/** For all the checks together: Discord waits 3 s for the first response. */
export const GATE_TIMEOUT_MS = 2000;
// When a payload says no limit: Discord's smallest.
const DEFAULT_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_CHOICES = 25;
const MAX_CHOICE = 100;

export interface RouterDependencies {
  readonly registry: Registry;
  readonly translator: Translator;
  readonly ports: GatewayPorts;
  readonly logger: Logger;
  isAllowedGuild(guildId: string): boolean;
  leaveGuild(guildId: string): Promise<void>;
  readonly newReference?: () => string;
}

export interface Router {
  /** Never rejects. `delivered` is the channel as the payload carried it, when the caller has it. */
  handle(interaction: Interaction, delivered?: DeliveredChannel): Promise<void>;
  /** Resolves when nothing is being handled. */
  idle(): Promise<void>;
}

interface Exchange {
  readonly interaction: HandledInteraction;
  readonly delivered: DeliveredChannel | undefined;
  locales: Locales;
  responder: Responder | null;
  /** What the logs say it was about, once that is known. */
  about: Target['fields'];
}

type Refusal = { readonly refusal: string; readonly key: string; readonly params?: MessageParams };
type Passed = { readonly target: Target; readonly context: HandlerContext };
type Verdict = Refusal | Passed | 'silent';

const refused = (refusal: string, key = `errors.${refusal}`, params?: MessageParams): Refusal => ({
  refusal,
  key,
  ...(params && { params }),
});

function deadline(milliseconds: number) {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('checks timed out'), { code: 'gate_timeout' })), milliseconds);
  });
  expired.catch(() => undefined);
  return {
    within: <T>(work: Promise<T>) => Promise.race([work, expired]),
    clear: () => clearTimeout(timer),
  };
}

// The fixed list of the core, and only for the core: a command that merely looks like one of these gets nothing.
const isExempt = ({ moduleId, access }: Target) =>
  moduleId === 'core' && access.command !== undefined && skipsBlockAndModuleSwitch(access.command);

const localeQuery = ({ interaction }: Exchange, guildId: string) => ({
  guildId,
  userId: interaction.user.id,
  userLocale: interaction.locale,
  guildLocale: interaction.guildLocale,
});

const cooling = (retryAfterSeconds: number) =>
  refused('cooldown', 'errors.cooldown', { seconds: Math.ceil(retryAfterSeconds) });

// Steps 2 to 5. Each answer of a port is awaited under the same deadline.
async function runGates(exchange: Exchange, deps: RouterDependencies, guildId: string): Promise<Verdict> {
  const { interaction } = exchange;
  const { ports, registry } = deps;
  const userId = interaction.user.id;
  const { within, clear } = deadline(GATE_TIMEOUT_MS);
  try {
    // Looked up first, only to know whether the block applies. Nothing is answered before it.
    const target = findTarget(interaction, registry);
    const exempt = target !== null && isExempt(target);
    // A fixed cooldown comes before anything is read, the block included: the text is in the language Discord says.
    if (target?.cooldown?.fixed) {
      exchange.about = target.fields;
      const query = { guildId, userId, ...target.cooldown, channelId: interaction.channelId, actorRoleIds: [] };
      const wait = await within(ports.checkCooldown(query));
      if (!wait.allowed) return cooling(wait.retryAfterSeconds);
    }
    if (!exempt && (await within(ports.isBlocked({ guildId, userId })))) return 'silent';
    exchange.locales = await within(ports.resolveLocale(localeQuery(exchange, guildId)));
    if (!target) {
      deps.logger.warn('interaction.unknown', { guildId, ...unknownFields(interaction) });
      return refused('unknown');
    }
    exchange.about = target.fields;
    if (!exempt && !(await within(ports.isModuleEnabled({ guildId, moduleId: target.moduleId })))) {
      return refused('module_disabled');
    }
    const actorRoleIds = roleIdsOf(interaction.member);
    if (!actorRoleIds) throw new Error('the interaction carries no member');
    const thread = threadParentOf(interaction.channel, exchange.delivered);
    const roles = { actorRoleIds, ...target.targetMember, ...thread };
    const actor = { kind: 'member', userId } as const;
    const channelId = interaction.channelId;
    const decision = await within(
      ports.authorize({ actor, guildId, ...(channelId && { channelId }), ...target.access, interaction: roles }),
    );
    if (!decision.allowed) return refused('denied', decision.reasonKey);
    if (target.cooldown && !target.cooldown.fixed) {
      const wait = await within(
        ports.checkCooldown({ guildId, userId, ...target.cooldown, channelId, actorRoleIds, ...thread }),
      );
      if (!wait.allowed) return cooling(wait.retryAfterSeconds);
    }
    const { member, guild } = exchange.locales;
    const context = { guildId, channelId, requestId: interaction.id, actor, interaction: roles, locales: { member, guild } };
    return { target, context };
  } finally {
    clear();
  }
}

function openResponder(exchange: Exchange, deps: RouterDependencies, moduleId: string): Responder | null {
  const { interaction } = exchange;
  if (interaction.isAutocomplete()) return null;
  const renderer = createRenderer(
    deps.translator,
    moduleId,
    (action) => deps.registry.component(moduleId, action)?.declaration,
  );
  return createResponder(interaction, renderer, () => exchange.locales);
}

// A text of the router's own, in the voice of the member.
const say = ({ locales }: Exchange, deps: RouterDependencies, key: string, params?: MessageParams) =>
  deps.translator.translate(locales.member, key, params, locales.gender ?? undefined);

const isChoiceValue = (value: string | number) =>
  typeof value === 'number' ? Number.isFinite(value) : value.length > 0 && value.length <= MAX_CHOICE;

async function sendChoices(exchange: Exchange, deps: RouterDependencies, choices: readonly AutocompleteChoice[]) {
  const { interaction } = exchange;
  if (!interaction.isAutocomplete() || interaction.responded) return;
  const label = (choice: AutocompleteChoice) =>
    'label' in choice
      ? choice.label
      : say(exchange, deps, choice.labelKey, choice.params);
  // Choice names are plain text: nothing to escape. One choice Discord would refuse costs the whole answer.
  const sendable = choices
    .map((choice) => ({ name: label(choice).slice(0, MAX_CHOICE), value: choice.value }))
    .filter(({ name, value }) => name.length > 0 && isChoiceValue(value));
  await interaction.respond(sendable.slice(0, MAX_CHOICES));
}

// A text of the router's own. Autocomplete has no place for one: it gets an empty list.
async function tell(exchange: Exchange, deps: RouterDependencies, key: string, params?: MessageParams) {
  if (exchange.interaction.isAutocomplete()) return sendChoices(exchange, deps, []);
  exchange.responder ??= openResponder(exchange, deps, 'errors');
  await exchange.responder?.notice(say(exchange, deps, key, escapeParams(params)));
}

async function runHandler(exchange: Exchange, deps: RouterDependencies, { target, context }: Passed) {
  const responder = openResponder(exchange, deps, target.moduleId);
  exchange.responder = responder;
  const core: CoreContext = {
    uploadLimit: exchange.interaction.attachmentSizeLimit ?? DEFAULT_UPLOAD_BYTES,
    async refreshLocales() {
      exchange.locales = await deps.ports.resolveLocale(localeQuery(exchange, context.guildId));
    },
  };
  const run = target.prepare(target.moduleId === 'core' ? { ...context, ...core } : context, {
    responder,
    respondChoices: (choices) => sendChoices(exchange, deps, choices),
  });
  if (!run) {
    deps.logger.warn('interaction.refused', { guildId: context.guildId, refusal: 'invalid_input', ...exchange.about });
    return tell(exchange, deps, 'errors.invalid_input');
  }
  // Only now: a refusal above must never come out as a public reply.
  if (target.defer) await responder?.defer(target.defer);
  await run();
  if (exchange.interaction.isAutocomplete()) return sendChoices(exchange, deps, []);
  if (!responder?.answered()) throw Object.assign(new Error('the handler did not answer'), { code: 'no_response' });
}

async function pipeline(exchange: Exchange, deps: RouterDependencies) {
  const { guildId } = exchange.interaction;
  if (!guildId) return tell(exchange, deps, 'errors.guild_only');
  if (!deps.isAllowedGuild(guildId)) {
    deps.logger.warn('guild.not_allowed', { guildId });
    try {
      await tell(exchange, deps, 'errors.server_not_allowed');
    } finally {
      await deps.leaveGuild(guildId);
    }
    return;
  }
  const verdict = await runGates(exchange, deps, guildId);
  if (verdict === 'silent') return;
  if ('refusal' in verdict) {
    deps.logger.info('interaction.refused', { guildId, refusal: verdict.refusal, ...exchange.about });
    return tell(exchange, deps, verdict.key, verdict.params);
  }
  return runHandler(exchange, deps, verdict);
}

const EXPLAINED = new Map<unknown, string>([
  [RESTJSONErrorCodes.MissingPermissions, 'errors.missing_permission'],
  [RESTJSONErrorCodes.MissingAccess, 'errors.missing_access'],
]);

// The member gets a generic text and a reference; the log gets the reference, the error class and its code.
async function fail(exchange: Exchange, deps: RouterDependencies, error: unknown) {
  const ref = (deps.newReference ?? (() => randomBytes(4).toString('hex')))();
  const { guildId } = exchange.interaction;
  deps.logger.error('interaction.failed', { ref, guildId, ...exchange.about, ...errorSummary(error) });
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  try {
    await tell(exchange, deps, EXPLAINED.get(code) ?? 'errors.failed', { ref });
  } catch (sendError) {
    deps.logger.warn('interaction.error_not_sent', { ref, ...errorSummary(sendError) });
  }
}

export function createRouter(deps: RouterDependencies): Router {
  const running = new Set<Promise<void>>();

  const serve = async (interaction: HandledInteraction, delivered: DeliveredChannel | undefined) => {
    const member = toLocale(interaction.locale);
    const guild = toLocale(interaction.guildLocale);
    const locales = { member, guild, gender: null };
    const exchange: Exchange = { interaction, delivered, locales, responder: null, about: {} };
    try {
      await pipeline(exchange, deps);
    } catch (error) {
      await fail(exchange, deps, error);
    }
  };

  return {
    async handle(interaction, delivered) {
      if (!isHandled(interaction)) return;
      const work = serve(interaction, delivered);
      running.add(work);
      try {
        await work;
      } finally {
        running.delete(work);
      }
    },
    async idle() {
      await Promise.allSettled([...running]);
    },
  };
}
