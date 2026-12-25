import type { Person } from './data.js';
import type { CallOptions, CallResult } from './moderation.js';

/** What the role check and the grant service ask of Discord (docs/contracts/joining-roles.md). */

export interface ChannelOverwrite {
  /** A role or a member. */
  readonly id: string;
  readonly type: 'role' | 'member';
  /** Permission bits. */
  readonly allow: string;
  readonly deny: string;
}

export interface ChannelOverwrites {
  readonly channelId: string;
  readonly overwrites: readonly ChannelOverwrite[];
}

export interface RolePort {
  /** The channels of the server that the bot can view, with their role and member overwrites, read from Discord now. */
  channels(guildId: string, signal: AbortSignal): Promise<readonly ChannelOverwrites[]>;
  /**
   * The member's roles and when their timeout ends (null without one), read from Discord now; null for who is not a
   * member.
   */
  member(
    person: Person,
    signal: AbortSignal,
  ): Promise<{ readonly roleIds: readonly string[]; readonly timedOutUntil: string | null } | null>;
  /** One role, never the member's whole list. */
  addRole(person: Person, roleId: string, options: CallOptions): Promise<CallResult>;
  removeRole(person: Person, roleId: string, options: CallOptions): Promise<CallResult>;
}
