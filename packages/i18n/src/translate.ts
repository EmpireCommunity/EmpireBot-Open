import { toLocale } from './catalog.js';
import type { Catalogs } from './parity.js';

export type TranslationParams = Readonly<Record<string, string | number>>;

export interface Translator {
  /** The text in exactly this language, or null. */
  find(locale: string, key: string): string | null;
  /** The text with its placeholders filled; English, then the key itself, when it is missing. */
  translate(locale: string, key: string, params?: TranslationParams): string;
}

function walk(node: unknown, segments: readonly string[]): string | null {
  if (segments.length === 0) return typeof node === 'string' ? node : null;
  const [first = '', ...rest] = segments;
  if (typeof node !== 'object' || node === null || !Object.hasOwn(node, first)) return null;
  return walk((node as Record<string, unknown>)[first], rest);
}

const PLACEHOLDER = /\{\{([A-Za-z0-9_]+)\}\}/g;

/** `onMissing` hears of a key or a language that is not there: a bug to report (docs/business-rules.md, 13). */
export function createTranslator(catalogs: Catalogs, onMissing: (key: string) => void = () => undefined): Translator {
  const find = (locale: string, key: string): string | null => {
    const [namespace = '', ...segments] = key.split('.');
    return walk(catalogs.get(locale)?.get(namespace), segments);
  };
  return {
    find,
    translate(locale, key, params = {}) {
      let text = find(toLocale(locale), key);
      if (text === null) {
        onMissing(key);
        text = find('en', key) ?? key;
      }
      // One pass, so a value that looks like a placeholder is never filled again.
      return text.replace(PLACEHOLDER, (whole, name: string) =>
        Object.hasOwn(params, name) ? String(params[name]) : whole,
      );
    },
  };
}
