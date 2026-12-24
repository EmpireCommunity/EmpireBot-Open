import type { Locale } from '@empirecommunity/bot-contracts';
import type { Translator } from '@empirecommunity/bot-i18n';

/** The one page and its results: plain HTML, one style sheet of our own, no script, nothing from elsewhere. */

/** What a visit ends in, with its status and its text (docs/contracts/panel.md, "What the person sees"). */
export const RESULTS = {
  intro: 200,
  recorded: 200,
  twoFactorOff: 403,
  notEligible: 403,
  cancelled: 200,
  invalid: 400,
  discordUnavailable: 503,
  syncing: 503,
  tooMany: 429,
  failed: 500,
} as const;

export type Result = keyof typeof RESULTS;

export const STYLE = `:root { color-scheme: light dark; }
body { margin: 0; padding: 2rem 1rem; font: 1.0625rem/1.5 system-ui, sans-serif; }
main { max-width: 34rem; margin: 0 auto; }
h1 { font-size: 1.5rem; line-height: 1.25; }
a { display: inline-block; padding: 0.5rem 0; }
a.button { padding: 0.625rem 1.25rem; border: 2px solid; border-radius: 0.375rem; font-weight: 600; text-decoration: none; }
a:focus-visible { outline: 3px solid; outline-offset: 3px; }
`;

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escape = (text: string) => text.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character);

function linkOf(result: Result, base: string, say: (key: string) => string): string {
  if (result === 'recorded') return '';
  if (result === 'intro') return `<p><a class="button" href="${base}/auth/login">${say('signIn')}</a></p>`;
  return `<p><a href="${base}/">${say('back')}</a></p>`;
}

/** `prefix` is the path of the public address, empty at the root. */
export function renderPage(translator: Translator, locale: Locale, result: Result, prefix: string): string {
  const say = (key: string) => escape(translator.translate(locale, `panel.verify.${key}`));
  const base = escape(prefix);
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${say('title')}</title>
<link rel="stylesheet" href="${base}/assets/verify.css">
</head>
<body>
<main>
<h1>${say('title')}</h1>
<p>${say(result)}</p>
${linkOf(result, base, say)}
</main>
</body>
</html>
`;
}
