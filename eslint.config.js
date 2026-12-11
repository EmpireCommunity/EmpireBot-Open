import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

import boundaries from './tools/boundaries/plugin.js';

export default defineConfig(
  globalIgnores(['**/dist/**', 'coverage/**', 'worktrees/**', '.maestri/**']),
  js.configs.recommended,
  tseslint.configs.strict,
  {
    plugins: { boundaries },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'boundaries/imports': 'error',
      'boundaries/described-disable': 'error',
    },
  },
  {
    // A handler that forgets to await its reply would end the process on a failure. Needs type information.
    files: ['{apps,packages}/*/src/**/*.ts'],
    ignores: ['**/*.test.ts', '**/*.testkit.ts'],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: { '@typescript-eslint/no-floating-promises': 'error' },
  },
  {
    files: ['**/*.js'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly', URL: 'readonly' } },
  },
);
