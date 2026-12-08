/** CLI: node check-parity.js <catalog tree>... where a tree holds one folder of JSON files per locale. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SUPPORTED_LOCALES } from '@empirecommunity/bot-contracts';

import { findParityProblems } from './parity.js';

function readCatalog(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read catalog ${file}`, { cause: error });
  }
}

function readLocale(directory: string): Map<string, unknown> {
  const files = readdirSync(directory).filter((name) => name.endsWith('.json'));
  return new Map(files.map((name) => [name.slice(0, -'.json'.length), readCatalog(join(directory, name))]));
}

const trees = process.argv.slice(2);
if (trees.length === 0) throw new Error('usage: check-parity <catalog tree>...');

const problems = trees.flatMap((tree) => {
  const catalogs = new Map(SUPPORTED_LOCALES.map((locale) => [locale, readLocale(join(tree, locale))]));
  return findParityProblems(catalogs).map((problem) => `${tree}: ${problem}`);
});

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`i18n: key parity holds in ${trees.length} catalog tree(s)`);
}
