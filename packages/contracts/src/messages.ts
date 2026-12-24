/**
 * What a bot part is given of message events (docs/contracts/messages.md, "Path of a message event"). One view per
 * stage, holding only what that stage may read: a handler never sees a payload of Discord.
 */

export interface MessageLocation {
  readonly guildId: string;
  readonly messageId: string;
  readonly channelId: string;
  /** The channel a thread belongs to; null outside threads. */
  readonly threadParentId: string | null;
  /** The category of the channel, or of a thread's parent. */
  readonly categoryId: string | null;
}

/** A new message, without its text. */
export interface ConsumedMessage extends MessageLocation {
  readonly authorId: string;
  /** Null when Discord did not send them: such a member is not resolved. */
  readonly authorRoleIds: readonly string[] | null;
  /** Milliseconds since the epoch. */
  readonly postedAt: number;
}

export interface GuardedMessage extends ConsumedMessage {
  /** Null when the host did not ask Discord for message content. */
  readonly content: string | null;
}

/**
 * What happened to messages, in the order it happened. `created` and `edited` come only when the host asks for message
 * content; an edit does not say whether the message was ever recorded.
 */
export type RecordedEvent =
  | (MessageLocation & {
      readonly kind: 'created';
      readonly authorId: string;
      readonly postedAt: number;
      /** Empty for a forward: its text is another person's. */
      readonly content: string;
      readonly attachments: number;
      readonly stickers: number;
      readonly forwarded: boolean;
    })
  | {
      readonly kind: 'edited';
      readonly guildId: string;
      readonly channelId: string;
      readonly messageId: string;
      readonly content: string;
      readonly editedAt: number;
    }
  /** Discord sends ids only: who deleted is not known. */
  | {
      readonly kind: 'deleted';
      readonly guildId: string;
      readonly channelId: string;
      readonly messageIds: readonly string[];
      readonly bulk: boolean;
    }
  /** The bot removed them by a rule. It and their `deleted` come in either order. */
  | {
      readonly kind: 'removed';
      readonly guildId: string;
      readonly rule: string;
      readonly messageIds: readonly string[];
    };

/** What an action removed, and the rule that made it. */
export interface Removal {
  readonly rule: string;
  readonly messages: readonly { readonly channelId: string; readonly messageId: string }[];
}

/** What the guard decided to do, run from a bounded queue apart from recording. It says what it removed. */
export type MessageAction = () => Promise<Removal | undefined>;

/**
 * Runs only where its module is on. The stages run in this order: `guard` (may remove the message, null when it did
 * not act), `record` (also when the guard acted) and `consume` (only when it did not).
 */
export type MessageHandler =
  | { readonly stage: 'guard'; check(message: GuardedMessage): Promise<MessageAction | null> }
  | {
      readonly stage: 'record';
      record(events: readonly RecordedEvent[]): Promise<void>;
      /** Events of a server that were lost before they were recorded, counted; at most once a minute. */
      dropped?(guildId: string, count: number): void;
    }
  | { readonly stage: 'consume'; consume(message: ConsumedMessage): Promise<void> };
