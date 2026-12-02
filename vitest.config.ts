import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    setupFiles: ['test/helpers/guards.ts'],
    // Property tests that build snapshot files run many cases; shared CI disks are slow.
    testTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      reporter: ['text', 'html'],
      // The pure core has no I/O to excuse an untested line, so it alone is held to a floor.
      thresholds: {
        'src/core/**': { lines: 90 },
      },
    },
  },
});
