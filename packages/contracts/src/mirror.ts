/**
 * The mirror of what the bot sees of its servers (docs/contracts/permissions.md, "Role mirror"). Types only: the bot
 * part reads the gateway, bot-db writes the rows. Ids and permission bits are strings.
 */

import type { LostCommand } from './alerts.js';

export interface MirrorRole {
  readonly roleId: string;
  readonly name: string;
  readonly position: number;
  readonly permissions: string;
  readonly managed: boolean;
}

/** Role overwrites only. */
export interface MirrorOverwrite {
  readonly roleId: string;
  readonly allow: string;
  readonly deny: string;
}

export interface MirrorChannel {
  readonly channelId: string;
  readonly parentId: string | null;
  readonly type: number;
  readonly position: number;
  /** Null when Discord hides the channel from the bot: then it has no overwrites either. */
  readonly name: string | null;
  readonly overwrites: readonly MirrorOverwrite[];
}

export interface MirrorGuildDetails {
  readonly name: string;
  readonly ownerId: string;
}

/** A server with every role and channel it has. */
export interface MirrorGuild extends MirrorGuildDetails {
  readonly guildId: string;
  readonly joinedAt: string | null;
  readonly roles: readonly MirrorRole[];
  readonly channels: readonly MirrorChannel[];
}

export interface MirrorMember {
  readonly userId: string;
  readonly joinedAt: string | null;
  /** Without @everyone. */
  readonly roleIds: readonly string[];
  /** Still on the rules screening. Absent when Discord did not say, which counts as still on it. */
  readonly pending?: boolean;
  /** An application's account. Told with an arrival, never stored. */
  readonly bot?: boolean;
}

/** What join roles wait for, told by the write that first saw it. */
export interface MemberArrival {
  readonly userId: string;
  readonly joinedAt: string | null;
  /**
   * `joined`: a membership the mirror had not seen. `screened`: rules screening ended. `learned`: a member who was
   * there already, of whom the mirror did not know whether screening had ended.
   */
  readonly kind: 'joined' | 'screened' | 'learned';
  readonly pending: boolean | null;
  readonly bot: boolean;
  /** Found in the member list, or held until it was read: it may be long past. */
  readonly listed?: boolean;
}

/** Someone the mirror had as a member who left. */
export interface MemberDeparture {
  readonly userId: string;
  /** The account's name as the event carried it, never a display name or nickname. Not stored. */
  readonly username: string;
  readonly bot: boolean;
  /** What the mirror knew of rules screening; null when it did not. */
  readonly pending: boolean | null;
}

export interface MirrorShard {
  readonly id: number;
  readonly count: number;
}

/** Every method is one transaction. None writes a member's language or gender. */
export interface MirrorStore {
  /** Events may have been missed: no server is fresh until synchronized again. */
  markAllStale(): Promise<void>;
  /** The bot is in this server. Replaces its roles and channels, and leaves it synchronizing. */
  saveGuild(guild: MirrorGuild): Promise<readonly LostCommand[]>;
  updateGuild(guildId: string, details: MirrorGuildDetails): Promise<void>;
  saveRole(guildId: string, role: MirrorRole): Promise<void>;
  /** With its member roles, grants and command rules, except the allow rules. */
  deleteRole(guildId: string, roleId: string): Promise<readonly LostCommand[]>;
  saveChannel(guildId: string, channel: MirrorChannel): Promise<void>;
  deleteChannel(guildId: string, channelId: string): Promise<readonly LostCommand[]>;
  saveMember(guildId: string, member: MirrorMember): Promise<MemberArrival | null>;
  /** Null when it was not a member already. */
  removeMember(guildId: string, userId: string): Promise<{ readonly pending: boolean | null } | null>;
  /** Only ever the complete list: whoever is not in it has left, and the server becomes fresh. */
  saveMemberList(guildId: string, members: readonly MirrorMember[]): Promise<readonly MemberArrival[]>;
  markStale(guildId: string): Promise<void>;
  /** The bot was removed. The database sets the dates. */
  markLeft(guildId: string): Promise<void>;
  /** Marks as left the servers of this shard that are not in the list. */
  markLeftExcept(guildIds: readonly string[], shard: MirrorShard): Promise<void>;
  heartbeat(guildIds: readonly string[]): Promise<void>;
}
