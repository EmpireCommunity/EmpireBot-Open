import {
  type AutocompleteChoice,
  type HandlerContext,
  parseCustomId,
} from '@empirecommunity/bot-contracts';
import type {
  AutocompleteInteraction,
  CommandInteraction as BaseCommandInteraction,
  Interaction,
  MessageComponentInteraction,
  ModalSubmitInteraction,
} from 'discord.js';

import { commandPath, readFields, readOptions, readPartialOptions, readSelected } from './input.js';
import type { CommandEntry, CommandType, ComponentEntry, Registry } from './registry.js';
import type { DeferMode, Responder } from './responder.js';
import { roleIdsOf } from './roles.js';

/** What an interaction asks for, looked up in the registry. Nothing here runs a handler or answers. */

// Every kind the library has today is one of these; isHandled still asks, for the ones a later version may add.
export type HandledInteraction = Interaction;
type CommandInteraction = Extract<Interaction, BaseCommandInteraction>;

export interface Tools {
  readonly responder: Responder | null;
  respondChoices(choices: readonly AutocompleteChoice[]): Promise<void>;
}

/** The part of an AuthorizationRequest that comes from the manifest. */
type Access =
  | { readonly capability: string; readonly command?: string }
  | { readonly public: true; readonly command: string };

export interface Target {
  readonly moduleId: string;
  /** For logs: what names it. Never the short id, which may be personal data, or the whole custom id. */
  readonly fields: Readonly<Record<string, string>>;
  readonly access: Access;
  /**
   * The command and what its manifest declares, which an override may change; null where there is no cooldown. A
   * component's is `fixed`: no override, and checked before anything is read.
   */
  readonly cooldown: { readonly command: string; readonly seconds: number; readonly fixed?: true } | null;
  /** The one member the command is about, when it can be only one and Discord sent their member data. */
  readonly targetMember: { readonly targetUserId: string; readonly targetRoleIds: readonly string[] } | null;
  readonly defer: DeferMode | null;
  /** The handler ready to run, or null when the input is not valid. */
  prepare(context: HandlerContext, tools: Tools): (() => Promise<void>) | null;
}

function access(declaration: { capability?: string | undefined; public?: true | undefined }, command?: string): Access {
  const { capability } = declaration;
  if (capability !== undefined) return { capability, ...(command !== undefined && { command }) };
  // The boot checks leave no other case; should one slip through, nothing runs.
  if (!declaration.public || command === undefined) throw new Error('neither a capability nor a public command');
  return { public: true, command };
}

function responderOf(tools: Tools): Responder {
  if (!tools.responder) throw new Error('this interaction takes no reply');
  return tools.responder;
}

function commandType(interaction: CommandInteraction): CommandType | null {
  if (interaction.isChatInputCommand()) return 'chat';
  if (interaction.isUserContextMenuCommand()) return 'user';
  return interaction.isMessageContextMenuCommand() ? 'message' : null;
}

const memberTarget = (targetUserId: unknown, member: unknown) => {
  const targetRoleIds = roleIdsOf(member);
  return typeof targetUserId === 'string' && targetRoleIds ? { targetUserId, targetRoleIds } : null;
};

// Only a user command, or a slash command that declares exactly one user option. A role option does not count.
function commandTargetMember(interaction: CommandInteraction, entry: CommandEntry) {
  if (interaction.isUserContextMenuCommand()) {
    return memberTarget(interaction.targetId, interaction.targetMember);
  }
  const users = entry.declaration.options?.filter((option) => option.type === 'user') ?? [];
  const [only] = users;
  if (!interaction.isChatInputCommand() || users.length !== 1 || !only) return null;
  const received = commandPath(interaction.options.data).options.find(({ name }) => name === only.name);
  return memberTarget(received?.value, received?.member);
}

function commandTarget(interaction: CommandInteraction, registry: Registry): Target | null {
  const type = commandType(interaction);
  if (type === null) return null;
  const received = interaction.isChatInputCommand() ? commandPath(interaction.options.data) : null;
  const name = [interaction.commandName, ...(received?.names ?? [])].join('.');
  const entry = registry.command(type, name);
  if (!entry) return null;
  const { key, cooldownSeconds = 0, options = [], defer = null } = entry.declaration;
  return {
    moduleId: entry.moduleId,
    fields: { module: entry.moduleId, command: key },
    access: access(entry.declaration, key),
    cooldown: { command: key, seconds: cooldownSeconds },
    targetMember: commandTargetMember(interaction, entry),
    defer,
    prepare(context, tools) {
      const values = readOptions(options, received?.options ?? []);
      if (values === null) return null;
      const responder = responderOf(tools);
      const targetId = interaction.isContextMenuCommand() ? interaction.targetId : null;
      return () =>
        entry.handler({
          ...context,
          options: values,
          targetId,
          reply: (spec) => responder.reply(spec),
          showModal: (spec) => responder.showModal(spec),
        });
    },
  };
}

function autocompleteTarget(interaction: AutocompleteInteraction, registry: Registry): Target | null {
  const received = commandPath(interaction.options.data);
  const entry = registry.command('chat', [interaction.commandName, ...received.names].join('.'));
  if (!entry?.autocomplete) return null;
  const handler = entry.autocomplete;
  const { key, options = [] } = entry.declaration;
  return {
    moduleId: entry.moduleId,
    fields: { module: entry.moduleId, command: key },
    access: access(entry.declaration, key),
    cooldown: null,
    targetMember: null,
    defer: null,
    prepare(context, tools) {
      const typed = readPartialOptions(options, received.options);
      if (typed === null) return null;
      return () => handler({ ...context, ...typed, respond: (choices) => tools.respondChoices(choices) });
    },
  };
}

function matchesType(interaction: MessageComponentInteraction | ModalSubmitInteraction, entry: ComponentEntry) {
  const { type } = entry.declaration;
  if (interaction.isModalSubmit()) return type === 'modal';
  if (interaction.isButton()) return type === 'button';
  return type === 'select' && interaction.isAnySelectMenu();
}

function runComponent(
  interaction: MessageComponentInteraction | ModalSubmitInteraction,
  entry: ComponentEntry,
  shortId: string,
  context: HandlerContext,
  responder: Responder,
): (() => Promise<void>) | null {
  const base = {
    ...context,
    shortId,
    reply: (spec: Parameters<Responder['reply']>[0]) => responder.reply(spec),
  };
  if (entry.kind === 'modal') {
    if (!interaction.isModalSubmit()) return null;
    const fields = readFields(entry.declaration.fields ?? [], interaction);
    return fields === null ? null : () => entry.handler({ ...base, fields });
  }
  if (interaction.isModalSubmit()) return null;
  const values = readSelected(interaction.isAnySelectMenu() ? interaction.values : []);
  if (values === null) return null;
  return () =>
    entry.handler({
      ...base,
      values,
      // A component interaction always has its message.
      messageId: interaction.message.id,
      update: (spec) => responder.update(spec),
      showModal: (spec) => responder.showModal(spec),
    });
}

function componentTarget(
  interaction: MessageComponentInteraction | ModalSubmitInteraction,
  registry: Registry,
): Target | null {
  const parts = parseCustomId(interaction.customId);
  const entry = parts && registry.component(parts.module, parts.action);
  if (!parts || !entry || !matchesType(interaction, entry)) return null;
  const { command, defer = null, cooldownSeconds: seconds } = entry.declaration;
  return {
    moduleId: entry.moduleId,
    fields: { module: parts.module, action: parts.action },
    access: access(entry.declaration, command),
    // No command key has a colon.
    cooldown: seconds === undefined ? null : { command: `${entry.moduleId}:components`, seconds, fixed: true },
    targetMember: null,
    // A modal that did not come from a message has none to update.
    defer: defer === 'update' && !interaction.isMessageComponent() ? 'ephemeral' : defer,
    prepare: (context, tools) => runComponent(interaction, entry, parts.shortId, context, responderOf(tools)),
  };
}

export function findTarget(interaction: HandledInteraction, registry: Registry): Target | null {
  if (interaction.isAutocomplete()) return autocompleteTarget(interaction, registry);
  if (interaction.isCommand()) return commandTarget(interaction, registry);
  return componentTarget(interaction, registry);
}

export function isHandled(interaction: Interaction): interaction is HandledInteraction {
  return (
    interaction.isCommand() ||
    interaction.isAutocomplete() ||
    interaction.isMessageComponent() ||
    interaction.isModalSubmit()
  );
}

/** What to log about an interaction that named nothing we have. All of it came from outside. */
export function unknownFields(interaction: HandledInteraction): Readonly<Record<string, string | number>> {
  if (interaction.isCommand() || interaction.isAutocomplete()) return { command: interaction.commandName };
  const parts = parseCustomId(interaction.customId);
  return parts ? { module: parts.module, action: parts.action } : { length: interaction.customId.length };
}
