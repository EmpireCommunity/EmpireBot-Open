import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['{apps,packages}/*/src/**/*.test.ts', 'tools/**/*.test.js'],
    // Integration tests need a database: vitest.integration.config.ts.
    exclude: ['**/node_modules/**', '**/*.int.test.ts'],
  },
});
