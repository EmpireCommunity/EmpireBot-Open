import type { Locale } from '@empirecommunity/bot-contracts';

/** The language the browser asks for first: Portuguese, or else English (docs/contracts/panel.md). */
export function pageLocale(acceptLanguage: string | undefined): Locale {
  let best: { readonly tag: string; readonly weight: number } | undefined;
  for (const preference of (acceptLanguage ?? '').split(',')) {
    const [tag = '', ...parameters] = preference.split(';').map((part) => part.trim());
    const q = parameters.find((parameter) => parameter.startsWith('q='))?.slice(2);
    const weight = q === undefined ? 1 : Number(q);
    // Of equal weights the first wins.
    if (tag !== '' && weight > (best?.weight ?? 0)) best = { tag, weight };
  }
  return best?.tag.toLowerCase().startsWith('pt') ? 'pt-BR' : 'en';
}
