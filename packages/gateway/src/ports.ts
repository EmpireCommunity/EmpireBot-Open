import type { Authorize } from '@empirecommunity/bot-contracts';
import type { CooldownQuery, CooldownResult, LocaleQuery, Locales } from '@empirecommunity/bot-core';

/**
 * What the interaction pipeline asks of the rest of the bot (docs/contracts/module.md, "Interaction pipeline"). Every
 * one is required and none has a default here. A port that throws or is too slow refuses the interaction.
 */
export interface GatewayPorts {
  /** A blocked member gets no reply at all. */
  isBlocked(query: { readonly guildId: string; readonly userId: string }): Promise<boolean>;
  isModuleEnabled(query: { readonly guildId: string; readonly moduleId: string }): Promise<boolean>;
  readonly authorize: Authorize;
  /** Counts the use when it allows it. */
  checkCooldown(query: CooldownQuery): Promise<CooldownResult>;
  /** The language and gender of replies to the member, and the language of text everyone in the channel reads. */
  resolveLocale(query: LocaleQuery): Promise<Locales>;
}
