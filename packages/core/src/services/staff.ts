import type {
  AuthorizationRequest,
  InteractionContext,
  MemberActor,
  PanelActor,
  StaffAudit,
} from '@empirecommunity/bot-contracts';

/** What every write service takes and answers (docs/contracts/module.md: services take plain values and an actor). */

export interface Staff {
  readonly actor: MemberActor | PanelActor;
  /** What the interaction delivered, when the request comes from Discord. */
  readonly interaction?: InteractionContext;
  readonly channelId?: string | null;
}

/** `reasonKey` is an i18n key under "errors". */
export type Outcome<Result extends object = object> =
  | ({ readonly ok: true } & Result)
  | { readonly ok: false; readonly reasonKey: string };

export const refuse = (code: string) => ({ ok: false, reasonKey: `errors.${code}` }) as const;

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
