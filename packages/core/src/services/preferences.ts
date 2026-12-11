import {
  type Gender,
  type Locale,
  type LocaleFacts,
  type MemberPreferences,
  SUPPORTED_LOCALES,
} from '@empirecommunity/bot-contracts';
import { loadLocaleFacts, type Pool, saveMemberPreferences } from '@empirecommunity/bot-db';

import type { Logger } from '../logger.js';
import { coreSettingsSchema } from '../manifest.js';

/** The language and gender of replies (docs/contracts/business-rules.md, section 13). */

export interface LocaleQuery {
  readonly guildId: string;
  readonly userId: string;
  /** What the member's Discord client uses, and what the server declares to Discord. */
  readonly userLocale: string;
  readonly guildLocale: string | null;
}

export interface Locales {
  readonly member: Locale;
  readonly guild: Locale;
  readonly gender: Gender | null;
}

const supported = (value: string | null): Locale | null => SUPPORTED_LOCALES.find((one) => one === value) ?? null;
const genderOf = (value: string | null): Gender | null => (value === 'female' || value === 'male' ? value : null);

// A Discord locale such as "en-GB" or "pt-BR", when its language is one of ours.
const ofDiscord = (code: string | null): Locale | null => {
  const language = code?.split('-')[0];
  return language === 'pt' ? 'pt-BR' : language === 'en' ? 'en' : null;
};

/** The member's own choice, else their client's language when it is one of ours, else the server's. */
export function resolveLocales(query: LocaleQuery, facts: LocaleFacts, serverChoice: Locale | null): Locales {
  const guild = serverChoice ?? ofDiscord(query.guildLocale) ?? 'en';
  const member = supported(facts.locale) ?? ofDiscord(query.userLocale) ?? guild;
  return { member, guild, gender: genderOf(facts.gender) };
}

export interface PreferenceService {
  resolveLocale(query: LocaleQuery): Promise<Locales>;
  /** What the member chose themselves; null where they chose nothing. */
  read(guildId: string, userId: string): Promise<{ readonly locale: Locale | null; readonly gender: Gender | null }>;
  save(guildId: string, userId: string, preferences: MemberPreferences): Promise<void>;
}

export function createPreferenceService(deps: {
  readonly pool: Pick<Pool, 'query'>;
  readonly logger: Logger;
}): PreferenceService {
  const { pool, logger } = deps;

  // Settings that do not validate must not silence the whole server: staff set the language again over them.
  const serverChoice = (guildId: string, stored: unknown): Locale | null => {
    if (stored === null) return null;
    const settings = coreSettingsSchema.safeParse(stored);
    if (settings.success) return settings.data.locale ?? null;
    logger.warn('settings.invalid', { guildId, module: 'core' });
    return null;
  };

  return {
    async resolveLocale(query) {
      const facts = await loadLocaleFacts(pool, query.guildId, query.userId);
      return resolveLocales(query, facts, serverChoice(query.guildId, facts.serverSettings));
    },
    async read(guildId, userId) {
      const { locale, gender } = await loadLocaleFacts(pool, guildId, userId);
      return { locale: supported(locale), gender: genderOf(gender) };
    },
    save: (guildId, userId, preferences) => saveMemberPreferences(pool, guildId, userId, preferences),
  };
}
