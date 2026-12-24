import type { Translator } from '@empirecommunity/bot-i18n';

/**
 * The refusal for a missing two-factor verification says where to verify when `PUBLIC_URL` is set
 * (docs/contracts/panel.md, "Configuration"). Whoever replies with that key gets the address.
 */
export function withPanelAddress(translator: Translator, publicUrl: string | undefined): Translator {
  if (!publicUrl) return translator;
  return {
    find: (locale, key) => translator.find(locale, key),
    translate: (locale, key, params, gender) =>
      key === 'errors.two_factor_required'
        ? translator.translate(locale, 'errors.two_factor_required_at', { url: publicUrl }, gender)
        : translator.translate(locale, key, params, gender),
  };
}
