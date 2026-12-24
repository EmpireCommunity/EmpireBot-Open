import type {
  AuthorizationRequest,
  InteractionContext,
  MemberActor,
  PanelActor,
  RoleHolders,
  StaffAudit,
} from '@empirecommunity/bot-contracts';

/** What every write service takes and answers (docs/contracts/module.md: services take plain values and an actor). */

export type Staff = { readonly channelId?: string | null } & (
  | {
      readonly actor: MemberActor;
      /** What the interaction delivered, when the request comes from Discord. */
      readonly interaction?: InteractionContext;
    }
  // The roles of a panel actor come from the mirror only.
  | { readonly actor: PanelActor; readonly interaction?: never }
);

/** Why nothing was written. `reasonKey` is an i18n key under "errors", and `params` what it names. */
export interface Failure {
  readonly ok: false;
  readonly reasonKey: string;
  readonly params?: Readonly<Record<string, string | number>>;
  /** With `errors.confirm_role_held`: send again with `confirmed` to write it. */
  readonly held?: readonly RoleHolders[];
}

export type Outcome<Result extends object = object> = ({ readonly ok: true } & Result) | Failure;

export const refuse = (code: string) => ({ ok: false, reasonKey: `errors.${code}` }) as const;

/** The revision a writer says it read, within the integer column that holds it. */
export const isRevision = (value: number) => Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;

export function requestFor(
  guildId: string,
  { actor, interaction, channelId }: Staff,
  capability: string,
  target?: { readonly userId: string },
): AuthorizationRequest {
  const scope = { guildId, capability, ...(channelId && { channelId }), ...(target && { target }) };
  if (actor.kind === 'panel') return { ...scope, actor };
  return { ...scope, actor, ...(interaction && { interaction }) };
}

export const auditOf = (guildId: string, { actor }: Staff, capability: string): StaffAudit => ({
  guildId,
  actorKind: actor.kind,
  actorId: actor.userId,
  action: capability,
});
