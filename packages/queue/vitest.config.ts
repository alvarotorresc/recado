import { configDefaults, defineConfig } from 'vitest/config';

// `vitest run` runs the regular suite; `vitest run --mode torture` runs test/torture only.
export default defineConfig(({ mode }) => {
  const torture = mode === 'torture';
  return {
    test: {
      include: [torture ? 'test/torture/**/*.test.ts' : 'test/**/*.test.ts'],
      exclude: [...configDefaults.exclude, ...(torture ? [] : ['test/torture/**'])],
      globalSetup: ['test/support/global-setup.ts'],
      testTimeout: torture ? 600_000 : 30_000,
      hookTimeout: torture ? 180_000 : 60_000,
      // Torture tests stop and restart the shared database, so they cannot overlap.
      fileParallelism: !torture,
      maxWorkers: torture ? 1 : 4,
    },
  };
});
