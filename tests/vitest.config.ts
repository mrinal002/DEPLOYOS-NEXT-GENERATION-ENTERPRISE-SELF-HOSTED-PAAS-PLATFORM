import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['{unit,integration,e2e}/**/*.test.ts'],
    globalSetup: ['./harness/global.ts'],
    testTimeout: 60000,
    hookTimeout: 90000,
    fileParallelism: true,
    maxWorkers: 8,
    minWorkers: 1,
    pool: 'forks',
  },
});
