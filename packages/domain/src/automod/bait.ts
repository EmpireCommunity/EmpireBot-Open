/**
 * Whether a channel may be the bait (docs/contracts/messages.md, "The bait channel"): a text channel that nobody has a
 * reason to write in. Checked when it is chosen, with the quiet day, and again at each trigger, without it.
 */

export interface BaitFacts {
  readonly type: number;
  readonly lastMessageId: string | null;
  readonly systemChannelId: string | null;
  readonly rulesChannelId: string | null;
  readonly hasThreads: boolean;
  /** The bot sees the channel and may delete in it. */
  readonly botMayAct: boolean;
}

export type BaitProblem = 'not_text' | 'system' | 'rules' | 'alert' | 'exempt' | 'threads' | 'permissions' | 'busy';

const TEXT = 0;
const DAY_MS = 86_400_000;
const DISCORD_EPOCH_MS = 1_420_070_400_000n;

/** When a message with this id was posted, in milliseconds. */
export const postedAtOf = (messageId: string): number => Number((BigInt(messageId) >> 22n) + DISCORD_EPOCH_MS);

export interface BaitContext {
  readonly alertChannelId: string | null;
  readonly exemptChannelIds: readonly string[];
  /** A channel being chosen must have no thread in use; later a thread does not switch the bait off. */
  readonly choosing?: boolean;
  /** Given the first time it is chosen: it must have had no message in the day before. */
  readonly now?: number;
}

export function baitProblem(channelId: string, facts: BaitFacts, context: BaitContext): BaitProblem | null {
  if (facts.type !== TEXT) return 'not_text';
  if (channelId === facts.systemChannelId) return 'system';
  if (channelId === facts.rulesChannelId) return 'rules';
  // The notice channel of the message log is refused here too, once that log exists.
  if (channelId === context.alertChannelId) return 'alert';
  if (context.exemptChannelIds.includes(channelId)) return 'exempt';
  if (context.choosing && facts.hasThreads) return 'threads';
  if (!facts.botMayAct) return 'permissions';
  const { lastMessageId } = facts;
  const busy = context.now !== undefined && lastMessageId !== null && postedAtOf(lastMessageId) > context.now - DAY_MS;
  return busy ? 'busy' : null;
}
