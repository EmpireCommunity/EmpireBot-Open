import type { ChannelOverwrite } from './roles.js';

/**
 * What staff who read the message log are checked against (docs/contracts/messages.md, "Reading"): read from Discord at
 * that moment, never from the mirror.
 */

export interface ChannelView {
  readonly channelId: string;
  /** Discord's channel type. */
  readonly type: number;
  /** The category it sits in. */
  readonly categoryId: string | null;
  readonly overwrites: readonly ChannelOverwrite[];
}

export interface ServerView {
  readonly ownerId: string;
  readonly roles: readonly { readonly roleId: string; readonly permissions: string }[];
  /** Those the bot can view, threads excluded. Discord leaves the others out. */
  readonly channels: readonly ChannelView[];
}

export interface LogViewPort {
  view(guildId: string, signal: AbortSignal): Promise<ServerView>;
  /** Whether the thread is still there and the bot can view it. */
  threadExists(guildId: string, threadId: string, signal: AbortSignal): Promise<boolean>;
}
