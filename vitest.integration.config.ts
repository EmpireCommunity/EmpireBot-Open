import { defineConfig } from 'vitest/config';

// Needs a throwaway PostgreSQL: TEST_DATABASE_HOST, TEST_DATABASE_PORT and TEST_DATABASE_SECRETS_DIR.
export default defineConfig({
  test: {
    include: ['{apps,packages}/*/src/**/*.int.test.ts', 'tools/**/*.int.test.ts'],
    // The database roles have connection limits shared by every test database.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
