import type { Authorize, Locale } from '@empirecommunity/bot-contracts';

/**
 * What the interaction pipeline asks of the rest of the bot (docs/contracts/module.md, "Interaction pipeline"). Every
 * one is required and none has a default here. A port that throws or is too slow refuses the interaction.
 */
export interface GatewayPorts {
  /** A blocked member gets no reply at all. */
  isBlocked(query: { readonly guildId: string; readonly userId: string }): Promise<boolean>;
  isModuleEnabled(query: { readonly guildId: string; readonly moduleId: string }): Promise<boolean>;
  readonly authorize: Authorize;
  checkCooldown(query: {
    readonly guildId: string;
    readonly userId: string;
    readonly command: string;
    readonly seconds: number;
  }): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number }>;
  /** The language of replies to the member, and of text everyone in the channel reads. */
  resolveLocale(query: {
    readonly guildId: string;
    readonly userId: string;
    readonly userLocale: string;
    readonly guildLocale: string | null;
  }): Promise<{ readonly member: Locale; readonly guild: Locale }>;
}
