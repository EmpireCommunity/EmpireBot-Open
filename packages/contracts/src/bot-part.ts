import type { InteractionContext, MemberActor } from './authorization.js';
import type { MessageHandler } from './messages.js';
import type { MemberArrival, MemberDeparture } from './mirror.js';
import type { Gender } from './records.js';

/**
 * What the bot part of a module exports and what its handlers are given (docs/contracts/module.md). Narrow on purpose:
 * no library object and no interaction token reaches a module, every text is an i18n key and nothing can mention.
 */

export type MessageParams = Readonly<Record<string, string | number>>;

export interface ButtonSpec {
  /** An action of this module declared with type "button". */
  readonly action: string;
  readonly shortId: string;
  readonly labelKey: string;
  /** For the label, which Discord shows as plain text. */
  readonly params?: MessageParams;
  readonly style?: 'primary' | 'secondary' | 'success' | 'danger';
}

export type SelectOption = { readonly value: string; readonly selected?: boolean } & (
  | { readonly labelKey: string; readonly params?: MessageParams }
  /** Text from data, such as an identifier. Discord shows it as plain text. */
  | { readonly label: string }
);

/** A select menu of an action declared with type "select". The choices arrive in `values`. */
export type SelectSpec = {
  readonly action: string;
  readonly shortId: string;
  readonly placeholderKey: string;
  /** Fewest and most that may be chosen; both 1 when absent. */
  readonly min?: number;
  readonly max?: number;
  readonly disabled?: boolean;
} & (
  | { readonly kind: 'string'; readonly options: readonly SelectOption[] }
  /** Discord fills in the roles; `selected` are the ids shown as chosen, which must exist. */
  | { readonly kind: 'role'; readonly selected?: readonly string[] }
  | {
      readonly kind: 'channel';
      readonly selected?: readonly string[];
      /** Discord channel types to offer; all when absent. */
      readonly channelTypes?: readonly number[];
    }
);

/** One more line of a message, under the first. */
export interface MessageLine {
  /** Full i18n key: namespace, then path. */
  readonly key: string;
  /** Escaped before they are placed in the text. */
  readonly params?: MessageParams;
  /** Longest a text parameter may be once escaped: a longer one is cut, never inside an escape. */
  readonly max?: Readonly<Record<string, number>>;
}

export interface MessageSpec {
  /** Full i18n key: namespace, then path. */
  readonly key: string;
  /** Escaped before they are placed in the text. */
  readonly params?: MessageParams;
  readonly lines?: readonly MessageLine[];
  readonly buttons?: readonly ButtonSpec[];
  /** Each takes a row of its own, above the buttons; Discord allows 5 rows. */
  readonly selects?: readonly SelectSpec[];
  /** The grammatical gender of the text; absent uses that of the member who is answered, null the neutral form. */
  readonly gender?: Gender | null;
}

/** A file the bot made, sent with a reply. */
export interface ReplyFile {
  readonly name: string;
  readonly content: string;
}

export interface ReplySpec extends MessageSpec {
  /** Visible to the channel, in the language of the server. Ephemeral when absent. */
  readonly public?: boolean;
  /** Only in an ephemeral reply. Each is sent before the next is asked for. */
  readonly files?: readonly ReplyFile[] | AsyncIterable<ReplyFile>;
}

export interface ModalSpec {
  /** An action of this module declared with type "modal". */
  readonly action: string;
  readonly shortId: string;
  /** What each text input starts with, by field id. */
  readonly values?: Readonly<Record<string, string>>;
}

export interface HandlerContext {
  readonly guildId: string;
  readonly channelId: string | null;
  /** The id of the interaction, not its token: a redelivered one has the same. */
  readonly requestId: string;
  readonly actor: MemberActor;
  /** For a service to call authorize with. */
  readonly interaction: InteractionContext;
  readonly locales: { readonly member: string; readonly guild: string };
}

export interface ReplyingContext extends HandlerContext {
  /** Must match the declared defer: a deferred reply cannot change its visibility. */
  reply(message: ReplySpec): Promise<void>;
}

export type OptionValues = Readonly<Record<string, string | number | boolean>>;

export interface CommandContext extends ReplyingContext {
  readonly options: OptionValues;
  /** The member or message a user or message command was used on. */
  readonly targetId: string | null;
  /** The first and only response: never after a declared defer. */
  showModal(modal: ModalSpec): Promise<void>;
}

export interface ComponentContext extends ReplyingContext {
  /** From the custom id, so from an untrusted source: load the state it names and check who may use it. */
  readonly shortId: string;
  /** What was chosen in a select menu; empty for a button. */
  readonly values: readonly string[];
  /** The message that holds the component: a copy elsewhere has the same custom id and another message id. */
  readonly messageId: string;
  /** Replaces the message that holds the component. */
  update(message: MessageSpec): Promise<void>;
  showModal(modal: ModalSpec): Promise<void>;
}

export interface ModalContext extends ReplyingContext {
  readonly shortId: string;
  readonly fields: Readonly<Record<string, string>>;
}

export type AutocompleteChoice = { readonly value: string | number } & (
  | { readonly labelKey: string; readonly params?: MessageParams }
  /** Text from data, such as the name of a saved item. */
  | { readonly label: string }
);

export interface AutocompleteContext extends HandlerContext {
  readonly focused: { readonly name: string; readonly value: string };
  readonly options: OptionValues;
  respond(choices: readonly AutocompleteChoice[]): Promise<void>;
}

export type CommandHandler = (context: CommandContext) => Promise<void>;
export type ComponentHandler = (context: ComponentContext) => Promise<void>;
export type ModalHandler = (context: ModalContext) => Promise<void>;
export type AutocompleteHandler = (context: AutocompleteContext) => Promise<void>;

/**
 * What a module does about members and roles. Called only for servers where it is on, after the mirror was written; an
 * event is a hint, and what matters is read from the mirror or from Discord.
 */
export interface MemberHandler {
  arrived?(guildId: string, arrivals: readonly MemberArrival[]): Promise<void>;
  left?(guildId: string, departure: MemberDeparture): Promise<void>;
  /** A role was made or changed. */
  rolesChanged?(guildId: string): Promise<void>;
  /** The process is ending: nothing new is started. */
  stop?(): Promise<void>;
}

/** Handlers by command key and by action. They must match the manifest exactly, or the boot fails. */
export interface BotPart {
  readonly moduleId: string;
  readonly commands?: Readonly<Record<string, CommandHandler>>;
  /** One per command that declares an option with autocomplete. */
  readonly autocomplete?: Readonly<Record<string, AutocompleteHandler>>;
  /** Buttons and select menus. */
  readonly components?: Readonly<Record<string, ComponentHandler>>;
  readonly modals?: Readonly<Record<string, ModalHandler>>;
  readonly members?: MemberHandler;
  /** The manifest then declares the `GuildMessages` intent. */
  readonly messages?: MessageHandler;
}
