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
  | 'role_permissions';
