import type { MemberArrival, MemberDeparture } from '@empirecommunity/bot-contracts';
import { type AlertService, type ConfigurationService, errorSummary, type Logger } from '@empirecommunity/bot-core';

/**
 * Posts the welcome and farewell texts (docs/contracts/joining-roles.md, "Welcome text" and "Bursts and rate limits"):
 * at most one message per channel in 10 s, naming up to 10 members and counting the rest, and no member twice in
 * 10 minutes. What waits is in memory, and no name is stored.
 */

export const GREETING_INTERVAL_MS = 10_000;
export const GREETINGS_NAMED = 10;
/** After Discord refuses a post, the channel waits this long: refusals count towards its limit for the whole bot. */
export const GREETING_REFUSED_PAUSE_MS = 10 * 60_000;
/** A join found later than this is not welcomed. */
const LATE_JOIN_MS = 24 * 60 * 60_000;
/** How many of one batch of arrivals are looked up: the message names ten and counts the rest. */
export const GREETINGS_JUDGED = 100;
/** Who waits or was greeted this recently is not greeted again; no more than this many are remembered. */
export const GREETING_REPEAT_MS = 10 * 60_000;
const REMEMBERED = 10_000;
/** How long a post may take. */
const CALL_MS = 10_000;

export type Greeting = 'welcome' | 'farewell';

export interface WelcomeSettings {
  readonly welcomeChannelId: string | null;
  readonly welcomeText: string | null;
  readonly farewellChannelId: string | null;
  readonly farewellText: string | null;
}

export interface GreeterOptions {
  readonly configuration: Pick<ConfigurationService, 'isModuleEnabled' | 'readSettings'>;
  /** Which of these are blocked from the bot: neither welcomed nor named. */
  readonly blockedAmong: (guildId: string, userIds: readonly string[]) => Promise<ReadonlySet<string>>;
  readonly server: (guildId: string) => Promise<{ readonly name: string; readonly members: number } | null>;
  /** A text of data as it is shown, with no markdown, mention or link of its own. */
  readonly escape: (value: string) => string;
  /** `compose` is given the translator of the server's language; only `userIds` can be pinged. */
  readonly post: (
    guildId: string,
    channelId: string,
    compose: (say: (key: string, params?: Record<string, number>) => string) => string,
    userIds: readonly string[],
    signal: AbortSignal,
  ) => Promise<void>;
  readonly alerts: Pick<AlertService, 'tell'>;
  readonly logger: Logger;
  readonly now?: () => number;
}

export interface Greeter {
  arrived(guildId: string, arrivals: readonly MemberArrival[]): Promise<void>;
  left(guildId: string, departure: MemberDeparture): Promise<void>;
  /** Resolves when nothing is being posted; what waits for its turn is not waited for. */
  idle(): Promise<void>;
  /** Drops what waits. */
  stop(): Promise<void>;
}

interface Batch {
  /** Member ids of a welcome, usernames of a farewell: no more than are named. */
  readonly named: string[];
  more: number;
}

interface Channel {
  readonly guildId: string;
  readonly channelId: string;
  readonly waiting: Map<Greeting, Batch>;
  /** When the next message may go. */
  next: number;
  timer: NodeJS.Timeout | undefined;
  posting: Promise<void> | null;
  /** Staff were told that posting fails; cleared by a message that goes through. */
  told: boolean;
}

const VARIABLE = /\{(member|username|server|count)\}/g;

const channelOf = (settings: WelcomeSettings, greeting: Greeting) =>
  greeting === 'welcome' ? settings.welcomeChannelId : settings.farewellChannelId;
const textOf = (settings: WelcomeSettings, greeting: Greeting) =>
  greeting === 'welcome' ? settings.welcomeText : settings.farewellText;

export function createGreeter(options: GreeterOptions): Greeter {
  const { configuration, logger, escape, now = Date.now } = options;
  const channels = new Map<string, Channel>();
  let stopped = false;
  // Member ids by server and greeting, oldest first: leaving and coming back earns no second message.
  const recent = new Map<string, number>();

  function unseen(guildId: string, greeting: Greeting, userId: string): boolean {
    const key = `${guildId}:${greeting}:${userId}`;
    if ((recent.get(key) ?? 0) > now()) return false;
    recent.delete(key);
    recent.set(key, now() + GREETING_REPEAT_MS);
    if (recent.size > REMEMBERED) recent.delete(recent.keys().next().value as string);
    return true;
  }

  // Null while the module is off.
  const settingsOf = async (guildId: string): Promise<WelcomeSettings | null> => {
    if (!(await configuration.isModuleEnabled({ guildId, moduleId: 'welcome' }))) return null;
    const { value } = await configuration.readSettings({ guildId, moduleId: 'welcome' });
    return value as unknown as WelcomeSettings;
  };

  // The staff text with its variables. In one pass, so that nothing put in is read again.
  async function textFor(state: Channel, greeting: Greeting, template: string, { named, more }: Batch) {
    const server = await options.server(state.guildId);
    return (say: (key: string, params?: Record<string, number>) => string) => {
      const list = (items: readonly string[]) =>
        more === 0 ? items.join(', ') : `${items.join(', ')} ${say('welcome.more', { count: more })}`;
      const values: Partial<Record<string, string>> = {
        server: escape(server?.name ?? ''),
        count: String(server?.members ?? 0),
        ...(greeting === 'welcome'
          ? { member: list(named.map((id) => `<@${id}>`)) }
          : { username: list(named.map(escape)) }),
      };
      return template.replace(VARIABLE, (whole, name: string) => values[name] ?? whole);
    };
  }

  // Read again when it goes: the text, the channel and the switch are those of now.
  async function post(state: Channel, greeting: Greeting, batch: Batch): Promise<boolean> {
    const { guildId, channelId } = state;
    const settings = await settingsOf(guildId);
    const template = settings && textOf(settings, greeting);
    if (!settings || !template || channelOf(settings, greeting) !== channelId) return false;
    const compose = await textFor(state, greeting, template, batch);
    const pinged = greeting === 'welcome' ? batch.named : [];
    try {
      await options.post(guildId, channelId, compose, pinged, AbortSignal.timeout(CALL_MS));
      state.told = false;
    } catch (error) {
      logger.warn('welcome.post_failed', { guildId, ...errorSummary(error) });
      // Missing access, or no such channel: the only failures staff can do something about. Another passes by itself.
      const { status } = error as { status?: number };
      if (status !== 403 && status !== 404) return true;
      state.next = now() + GREETING_REFUSED_PAUSE_MS;
      // Told again at the next refusal when this one did not arrive.
      const line = { key: 'welcome.alerts.postFailed', params: { channel: channelId } };
      state.told ||= await options.alerts.tell(guildId, line);
    }
    return true;
  }

  async function flush(state: Channel): Promise<void> {
    // One message, of one kind: the other takes the next turn.
    for (const [greeting, batch] of [...state.waiting]) {
      state.waiting.delete(greeting);
      const sent = await post(state, greeting, batch).catch((error: unknown) => {
        logger.error('welcome.failed', { guildId: state.guildId, ...errorSummary(error) });
        return false;
      });
      if (!sent) continue;
      state.next = Math.max(state.next, now() + GREETING_INTERVAL_MS);
      return;
    }
  }

  function schedule(state: Channel): void {
    if (stopped || state.timer || state.posting || state.waiting.size === 0) return;
    // Also with no wait: what arrives in the same turn goes in one message.
    state.timer = setTimeout(
      () => {
        state.timer = undefined;
        state.posting = flush(state).finally(() => {
          state.posting = null;
          schedule(state);
        });
      },
      Math.max(0, state.next - now()),
    ).unref();
  }

  function add(
    guildId: string,
    channelId: string,
    greeting: Greeting,
    names: readonly string[],
    uncounted = 0,
  ): void {
    if (stopped || names.length === 0) return;
    const state = channels.get(channelId) ?? {
      guildId,
      channelId,
      waiting: new Map<Greeting, Batch>(),
      next: 0,
      timer: undefined,
      posting: null,
      told: false,
    };
    channels.set(channelId, state);
    const batch = state.waiting.get(greeting) ?? { named: [], more: 0 };
    state.waiting.set(greeting, batch);
    batch.more += uncounted;
    // Once each, also when a long pause outlasts what is remembered: Discord refuses a repeated id.
    for (const name of names) {
      if (batch.named.includes(name)) continue;
      if (batch.named.length < GREETINGS_NAMED) batch.named.push(name);
      else batch.more += 1;
    }
    schedule(state);
  }

  return {
    async arrived(guildId, arrivals) {
      // Welcome is sent after screening, and bots are neither welcomed nor named. A member who was there already, and
      // whose screening was only now learned, is no newcomer. Nor is an old member whose screening the member list shows
      // to have ended while nobody was looking.
      const due = arrivals.filter(({ bot, pending, kind, joinedAt, listed }) => {
        if (bot || pending !== false || kind === 'learned') return false;
        return (kind === 'screened' && !listed) || Date.parse(joinedAt ?? '') >= now() - LATE_JOIN_MS;
      });
      if (due.length === 0) return;
      const settings = await settingsOf(guildId);
      if (!settings?.welcomeText || settings.welcomeChannelId === null) return;
      const fresh = due.map(({ userId }) => userId).filter((userId) => unseen(guildId, 'welcome', userId));
      if (fresh.length === 0) return;
      const judged = fresh.slice(0, GREETINGS_JUDGED);
      const blocked = await options.blockedAmong(guildId, judged);
      const welcomed = judged.filter((userId) => !blocked.has(userId));
      add(guildId, settings.welcomeChannelId, 'welcome', welcomed, fresh.length - judged.length);
    },
    async left(guildId, { userId, username, bot, pending }) {
      // Who never got through the screening was never welcomed either.
      if (bot || pending === true || username === '') return;
      const settings = await settingsOf(guildId);
      if (!settings?.farewellText || settings.farewellChannelId === null) return;
      if ((await options.blockedAmong(guildId, [userId])).has(userId) || !unseen(guildId, 'farewell', userId)) return;
      add(guildId, settings.farewellChannelId, 'farewell', [username]);
    },
    async idle() {
      await Promise.all([...channels.values()].map(({ posting }) => posting));
    },
    async stop() {
      stopped = true;
      for (const state of channels.values()) {
        clearTimeout(state.timer);
        state.waiting.clear();
      }
      await this.idle();
    },
  };
}
