/** Why a request is refused. Each is an i18n key under "errors", and what a denied audit row says. */
export type Refusal =
  | 'denied'
  | 'channel_not_allowed'
  | 'permissions_unavailable'
  | 'two_factor_required'
  | 'actor_suspended'
  | 'target_self'
  | 'target_owner'
  | 'target_bot'
  | 'target_above_you'
  | 'target_above_bot'
  | 'role_above_you'
  | 'role_above_bot'
  | 'role_not_assignable'
  /** The role is not in a mirror that is up to date: it was deleted. */
  | 'role_missing'
  | 'role_permissions'
  /** A capability of the bot, granted or through a module's setting, that may not come with it. */
  | 'role_grants'
  /** A member may not take off a role that keeps them from something. */
  | 'role_restricts'
  /** The role opens a channel that the staff member does not have that much of. */
  | 'role_channel_access';
