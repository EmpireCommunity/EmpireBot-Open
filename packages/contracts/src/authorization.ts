/** The one authorization function (docs/contracts/permissions.md). Types only: the resolution is in bot-core. */

export interface MemberActor {
  readonly kind: 'member';
  readonly userId: string;
}

export interface PanelActor {
  readonly kind: 'panel';
  readonly userId: string;
}

/** Work the bot starts itself; `origin` is a code, `<module>.<rule>`. */
export interface SystemActor {
  readonly kind: 'system';
  readonly origin: string;
}

/**
 * What the interaction being handled delivered. Filled by the interaction router only. The role lists leave out
 * @everyone. The two target fields come together or not at all. Absent means unknown, never "no roles": a hierarchy
 * check without them denies. `targetRoleIds` counts only when the target being checked is `targetUserId`.
 */
export type InteractionContext = {
  readonly actorRoleIds: readonly string[];
  /** Only for a thread; null when its parent is not known. */
  readonly threadParentId?: string | null;
} & (
  | { readonly targetUserId: string; readonly targetRoleIds: readonly string[] }
  | { readonly targetUserId?: never; readonly targetRoleIds?: never }
);

/** How a role is given when no staff member gives it each time (docs/contracts/permissions.md, "Role contents"). */
export type RolePurpose = 'join' | 'verification' | 'panel';

export interface RoleTarget {
  readonly roleId: string;
  /** The member who gets or loses it; absent while the role is only being configured. */
  readonly userId?: string;
  /** Absent: add. */
  readonly change?: 'add' | 'remove';
  /**
   * Set by the service that asks, never from input. On a member's own request, `verification` picks that row of role
   * contents. On a staff member's, the role is being configured to be given that way, and both rows apply.
   */
  readonly purpose?: RolePurpose;
}

interface AuthorizationScope {
  readonly guildId: string;
  /** Channel rules apply only when present. */
  readonly channelId?: string;
  /** Key of the command whose command rules apply. */
  readonly command?: string;
  /** Requests given the same object share one read of the server's channels: a save that asks about several roles. */
  readonly batch?: object;
  /** With `roleId` it is a role change, otherwise an action on the member. */
  readonly target?: { readonly userId: string } | RoleTarget;
}

type MemberRequest = { readonly actor: MemberActor; readonly interaction?: InteractionContext } & (
  | { readonly capability: string; readonly public?: never }
  /** Only the router sets `public`, from the manifest. */
  | { readonly public: true; readonly command: string; readonly capability?: never }
);

interface UnattendedRequest {
  readonly actor: PanelActor | SystemActor;
  readonly capability: string;
  readonly public?: never;
  readonly interaction?: never;
}

/** Exactly one of `capability` and `public`. A request that got past the types with neither or both is denied. */
export type AuthorizationRequest = AuthorizationScope & (MemberRequest | UnattendedRequest);

export type AuthorizationResult =
  | { readonly allowed: true }
  /** `reasonKey` is an i18n key: the member is told why, without data about anyone else. */
  | { readonly allowed: false; readonly reasonKey: string };

export type Authorize = (request: AuthorizationRequest) => Promise<AuthorizationResult>;
