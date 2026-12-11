import type { Locale } from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { resolveLocales } from './preferences.js';

const facts = (locale: string | null = null, gender: string | null = null) =>
  ({ locale, gender, serverSettings: null });

describe('the language and gender of a reply', () => {
  it.each<[string, string | null, string, string | null, Locale | null, Locale, Locale]>([
    ['their own choice', 'pt-BR', 'en-US', null, null, 'pt-BR', 'en'],
    ['their client, when it is one of ours', null, 'pt-BR', null, 'en', 'pt-BR', 'en'],
    ['the server, for a client in another language', null, 'fr', 'pt-BR', null, 'pt-BR', 'pt-BR'],
    ['what staff chose for the server over what Discord says', null, 'fr', 'en-US', 'pt-BR', 'pt-BR', 'pt-BR'],
    ['English when nothing says anything', null, 'ja', null, null, 'en', 'en'],
    ['not a stored value we do not have', 'fr', 'en-GB', null, null, 'en', 'en'],
  ])('follows %s', (_, stored, userLocale, guildLocale, server, member, guild) => {
    const query = { guildId: '1', userId: '2', userLocale, guildLocale };

    expect(resolveLocales(query, facts(stored), server)).toEqual({ member, guild, gender: null });
  });

  it.each([
    ['female', 'female'],
    ['male', 'male'],
    ['other', null],
    [null, null],
  ])('uses the stored gender %j as %j', (stored, gender) => {
    const query = { guildId: '1', userId: '2', userLocale: 'en-US', guildLocale: null };

    expect(resolveLocales(query, facts(null, stored), null).gender).toBe(gender);
  });
});
