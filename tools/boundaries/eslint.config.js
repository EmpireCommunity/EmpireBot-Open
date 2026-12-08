// Second lint pass, run with --no-inline-config: no comment in the code can switch these rules off.
import tseslint from 'typescript-eslint';

import boundaries from './plugin.js';

/** @type {import('eslint').Linter.Config[]} */
const config = [
  { ignores: ['**/dist/**', '**/node_modules/**'] },
  {
    files: ['{apps,packages}/**/*.{js,mjs,cjs,ts,mts,cts,tsx,jsx}'],
    languageOptions: { parser: tseslint.parser },
    plugins: { boundaries },
    rules: { 'boundaries/imports': 'error', 'boundaries/described-disable': 'error' },
  },
];

export default config;
