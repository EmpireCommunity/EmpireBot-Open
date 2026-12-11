import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Locale, SUPPORTED_LOCALES } from '@empirecommunity/bot-contracts';

import type { Catalogs } from './parity.js';

/** The catalogs this package ships: one folder of namespace files per locale. */
export const sharedCatalogDirectory: string = fileURLToPath(new URL('../locales', import.meta.url));

function readCatalog(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read catalog ${file}`, { cause: error });
  }
}

function readLocale(directory: string): [string, unknown][] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => [name.slice(0, -'.json'.length), readCatalog(join(directory, name))]);
}

/** Every tree merged by namespace. A namespace in two trees stops the boot (docs/contracts/packages.md, section 7). */
export function readCatalogs(trees: readonly string[]): Catalogs {
  return new Map(
    SUPPORTED_LOCALES.map((locale) => {
      const files = new Map<string, unknown>();
      for (const [namespace, content] of trees.flatMap((tree) => readLocale(join(tree, locale)))) {
        if (files.has(namespace)) throw new Error(`namespace "${namespace}" is in two catalog trees`);
        files.set(namespace, content);
      }
      return [locale, files] as const;
    }),
  );
}

/** Our language for a Discord locale such as "pt-BR" or "en-GB"; English for what we do not have. */
export function toLocale(discordLocale: string | null | undefined): Locale {
  return discordLocale?.startsWith('pt') ? 'pt-BR' : 'en';
}
