import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Unit and integration tests together, so it needs the throwaway PostgreSQL of vitest.integration.config.ts.
export default defineConfig({
  resolve: {
    // Packages are normally loaded from dist: measured from source instead.
    alias: [
      { find: /^@empirecommunity\/bot-contracts$/, replacement: source('./packages/contracts/src/index.ts') },
      { find: /^@empirecommunity\/bot-core$/, replacement: source('./packages/core/src/index.ts') },
      { find: /^@empirecommunity\/bot-i18n$/, replacement: source('./packages/i18n/src/index.ts') },
      { find: /^@empirecommunity\/bot-db$/, replacement: source('./packages/db/src/index.ts') },
    ],
  },
  test: {
    include: ['packages/{contracts,core,db,gateway,i18n}/src/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['packages/{contracts,core,db,gateway,i18n}/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/*.testkit.ts'],
      reporter: ['text'],
    },
  },
});
