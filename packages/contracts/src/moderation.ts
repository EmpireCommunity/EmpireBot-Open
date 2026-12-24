/**
 * Punishments and what the bot asks of Discord for them (docs/contracts/moderation.md, "Code"). Types, and the size of
 * a page of the ban list: the rules are in bot-domain, the calls in bot-gateway.
 */
import type { MessageSpec } from './bot-part.js';
import type { Person } from './data.js';

/** The most Discord gives in one page of the ban list: a page with fewer is the last one. */
export const BAN_PAGE_SIZE = 1000;

export type PunishmentKind = 'ban' | 'kick' | 'mute' | 'warn';
export type CaseState = 'pending' | 'applied' | 'failed' | 'unknown';
export type CaseClosure = 'expired' | 'lifted' | 'lifted_by_hand' | 'replaced' | 'voided' | 'not_found';

export interface ModerationCase {
  readonly guildId: string;
  /** From 1, in each server. */
  readonly number: number;
  readonly kind: PunishmentKind;
  readonly targetId: string;
  /** Null once erased, and of a case a rule of the bot made. */
  readonly authorId: string | null;
  readonly authorErased: boolean;
  /** The origin of the rule that made it, such as `automod.flood`; null when a person did. */
  readonly rule: string | null;
  readonly reason: string;
  readonly state: CaseState;
  /** Null while the direct message has no outcome. */
  readonly messageSent: boolean | null;
  readonly createdAt: Date;
  /** Of a mute or a temporary ban; null for a permanent ban. */
  readonly endsAt: Date | null;
  readonly undoBy: string | null;
  readonly undoReason: string | null;
  readonly closedAt: Date | null;
  readonly closedAs: CaseClosure | null;
}

/**
 * How Discord answered a call. `not_found`: a 404, for what the call named. `unknown`: a timeout, a 5xx or the abort,
 * so that it may or may not have happened.
 */
export type CallResult = 'done' | 'refused' | 'not_found' | 'unknown';

export interface CallOptions {
  /** For the audit log, such as `#<case> <actor id> <reason>`: the port cuts it with `auditReason`. */
  readonly reason: string;
  /** Once aborted the call is never sent, also when a rate limit is holding it. */
  readonly signal: AbortSignal;
}

/** The reads throw when Discord cannot be read: null is a definite answer. */
export interface ModerationPort {
  /** Null when the person is not in the server. */
  member(person: Person): Promise<{ readonly timeoutUntil: Date | null } | null>;
  /** Null when the person is not banned. `signal` aborts the request. */
  ban(person: Person, signal?: AbortSignal): Promise<{ readonly reason: string | null } | null>;
  /** The ids of up to `BAN_PAGE_SIZE` banned users above `after`, ascending. */
  bans(guildId: string, after: string): Promise<readonly string[]>;
  /** Whether the bot holds the permission that lifting a ban needs, with no request to Discord. */
  mayUnban(guildId: string): Promise<boolean>;
  /** Whether the bot has the permission, and for a member may do it to them. */
  mayAct(person: Person, action: 'ban' | 'kick' | 'mute'): Promise<boolean>;
  addBan(person: Person, options: CallOptions & { readonly deleteMessageSeconds: number }): Promise<CallResult>;
  removeBan(person: Person, options: CallOptions): Promise<CallResult>;
  kick(person: Person, options: CallOptions): Promise<CallResult>;
  /** A null end removes the timeout. */
  setTimeout(person: Person, until: Date | null, options: CallOptions): Promise<CallResult>;
  /**
   * In the person's saved language, else the server's, with `server` added to the parameters as the server's name. True
   * only when Discord took the message.
   */
  directMessage(person: Person, message: MessageSpec, signal: AbortSignal): Promise<boolean>;
}

/** What staff must be told about: one line each, with no name and no reason. */
export type StaffNotice =
  | {
      /** `not_lifted`: still open an hour after its end. `replaced`: the ban in force is not the case's, so it stays. */
      readonly problem: 'not_lifted' | 'replaced';
      readonly number: number;
      /** Null once the member erased their data: the line has the case number only. */
      readonly memberId: string | null;
    }
  | {
      /** `unconfirmed`: Discord did not say whether the punishment happened. */
      readonly problem: 'punished_ban' | 'punished_mute' | 'unconfirmed';
      readonly rule: string;
      readonly number: number;
      readonly memberId: string;
    }
  | { readonly problem: 'over_limit'; readonly rule: string; readonly memberId: string }
  /** The bait channel stopped being one: nothing is done in it. */
  | { readonly problem: 'bait_unqualified'; readonly rule: string; readonly channelId: string }
  /** The bot may not delete, mute or ban what a rule asked. */
  | { readonly problem: 'missing_permission'; readonly rule: string }
  /** Automatic bans reached their limit: the owner is told by direct message too. */
  | { readonly problem: 'bans_stopped'; readonly rule: string };

export interface ModerationStaffPort {
  /**
   * At most one message for these, on the route of the change alerts, mentioning nobody. True once they count as told:
   * delivered, or refused for good. Never rejects.
   */
  tell(guildId: string, notices: readonly StaffNotice[]): Promise<boolean>;
}
