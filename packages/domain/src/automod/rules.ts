/**
 * The three rules of automod as pure functions (docs/contracts/messages.md, "Automod"). They see ids, times and a keyed
 * hash of a message's text, never the text.
 */

export const FLOOD_LEVELS = {
  strict: { messages: 5, seconds: 5 },
  normal: { messages: 8, seconds: 10 },
  relaxed: { messages: 12, seconds: 10 },
} as const;

export const REPEATED_LEVELS = {
  strict: { messages: 3, seconds: 60 },
  normal: { messages: 5, seconds: 60 },
  relaxed: { messages: 8, seconds: 120 },
} as const;

/** Shorter text is short chat ("ok", "kkkk") and never counts as repeated. */
export const MIN_REPEATED_LENGTH = 5;
/** How long a member who posted in the bait channel stays one who triggered. */
const BAIT_SECONDS = 60;
/** As long as the longest window of a rule. */
export const KEEP_MS = 120_000;

export const AUTOMOD_MUTE_SECONDS = { '10m': 600, '1h': 3600, '1d': 86_400, '1w': 604_800 } as const;
/** A bait ban always ends. */
export const BAIT_BAN_SECONDS = { '1d': 86_400, '3d': 259_200, '1w': 604_800, '2w': 1_209_600, '30d': 2_592_000 } as const;

export type Level = 'off' | keyof typeof FLOOD_LEVELS;
export type MuteChoice = keyof typeof AUTOMOD_MUTE_SECONDS;

export interface CountingRule {
  readonly level: Level;
  readonly action: 'delete' | 'mute';
  readonly mute: MuteChoice;
}

export interface AutomodSettings {
  readonly flood: CountingRule;
  readonly repeated: CountingRule;
  readonly bait: {
    readonly channelId: string | null;
    readonly action: 'mute' | 'ban';
    readonly mute: MuteChoice;
    readonly ban: keyof typeof BAIT_BAN_SECONDS;
  };
  readonly exemptRoleIds: readonly string[];
  readonly exemptChannelIds: readonly string[];
}

/** Every rule starts off; what is here is what one does once it is turned on. The level proposed is `normal`. */
export const AUTOMOD_DEFAULTS: AutomodSettings = {
  flood: { level: 'off', action: 'mute', mute: '10m' },
  repeated: { level: 'off', action: 'mute', mute: '10m' },
  bait: { channelId: null, action: 'mute', mute: '1d', ban: '1w' },
  exemptRoleIds: [],
  exemptChannelIds: [],
};

export type RuleName = 'bait' | 'flood' | 'repeated';

/** One message of a member, as a rule counts it. */
export interface Seen {
  readonly messageId: string;
  readonly channelId: string;
  /** Of a message in a thread; absent otherwise. */
  readonly threadParentId?: string | null;
  /** When it was posted, in milliseconds. */
  readonly at: number;
  /** A keyed hash of the text; null for text too short to repeat, none, or a forward. */
  readonly text: string | null;
}

export interface Verdict {
  readonly rule: RuleName;
  /** What "delete" removes: the messages counted, the current one among them. */
  readonly counted: readonly Seen[];
  /** How long the member stays one who triggered. */
  readonly seconds: number;
}

/** Whether a message was posted in the bait channel, or in a thread under it. */
export const inBait = (
  { bait: { channelId } }: AutomodSettings,
  message: { readonly channelId: string; readonly threadParentId?: string | null },
): boolean => channelId !== null && (message.channelId === channelId || message.threadParentId === channelId);

/** The first rule that acts on the current message: bait, then flood, then repeated. `seen` holds it too. */
export function judge(settings: AutomodSettings, seen: readonly Seen[], current: Seen): Verdict | null {
  if (inBait(settings, current)) {
    return { rule: 'bait', counted: [current], seconds: BAIT_SECONDS };
  }
  const within = (seconds: number) => seen.filter(({ at }) => at > current.at - seconds * 1000 && at <= current.at);
  const { flood, repeated } = settings;
  if (flood.level !== 'off') {
    const { messages, seconds } = FLOOD_LEVELS[flood.level];
    const counted = within(seconds);
    if (counted.length >= messages) return { rule: 'flood', counted, seconds };
  }
  if (repeated.level !== 'off' && current.text !== null) {
    const { messages, seconds } = REPEATED_LEVELS[repeated.level];
    const counted = within(seconds).filter(({ text }) => text === current.text);
    if (counted.length >= messages) return { rule: 'repeated', counted, seconds };
  }
  return null;
}

export interface Placed {
  readonly channelId: string;
  readonly threadParentId: string | null;
  readonly categoryId: string | null;
  /** Null when Discord did not send them. */
  readonly authorRoleIds: readonly string[] | null;
}

/**
 * What the settings and the message alone spare: an exempt role, an exempt channel (a thread follows its channel, and a
 * channel its category) and a member whose roles nobody knows. Who is staff is asked apart.
 */
export function isExempt({ exemptRoleIds, exemptChannelIds }: AutomodSettings, message: Placed): boolean {
  const { channelId, threadParentId, categoryId, authorRoleIds } = message;
  if (authorRoleIds === null) return true;
  if (authorRoleIds.some((roleId) => exemptRoleIds.includes(roleId))) return true;
  return [channelId, threadParentId, categoryId].some((id) => id !== null && exemptChannelIds.includes(id));
}
