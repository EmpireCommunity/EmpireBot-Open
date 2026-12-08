/** The one authorization function (docs/contracts/permissions.md). Types only: the resolution is in bot-core. */

export interface MemberActor {
  readonly kind: 'member';
  readonly userId: string;
}

/** Roles as the interaction being handled delivered them. Filled by the interaction router only. */
export interface InteractionRoles {
  readonly actorRoleIds: readonly string[];
  readonly targetRoleIds?: readonly string[];
}

export interface AuthorizationRequest {
  readonly actor: MemberActor;
  readonly guildId: string;
  readonly channelId?: string;
  /** Key of the command whose channel rules and denies apply. */
  readonly command?: string;
  readonly capability?: string;
  /** Only the router sets it, from the manifest. Without a capability it must be true. */
  readonly public?: boolean;
  readonly target?: { readonly userId?: string; readonly roleId?: string };
  readonly interaction?: InteractionRoles;
}

export type AuthorizationResult =
  | { readonly allowed: true }
  /** `reasonKey` is an i18n key: the member is told why, without data about anyone else. */
  | { readonly allowed: false; readonly reasonKey: string };

export type Authorize = (request: AuthorizationRequest) => Promise<AuthorizationResult>;
