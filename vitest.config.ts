import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/setup/global.ts'],
    fileParallelism: false,
    env: { LOG_LEVEL: 'silent' },
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
