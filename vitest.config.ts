import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Property tests that build snapshot files run many cases; shared CI disks are slow.
    testTimeout: 60_000,
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    setupFiles: ['test/helpers/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      reporter: ['text', 'html'],
      // The spec's line target for the pure modules; directories are added as they are created.
      thresholds: {
        'src/core/**': { lines: 90 },
      },
    },
  },
});
