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
    files: ['**/*.js'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly', URL: 'readonly' } },
  },
);
