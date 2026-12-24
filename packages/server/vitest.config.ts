import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

// `vitest run` runs the regular suite; `vitest run --mode torture` runs test/torture only.
export default defineConfig(({ mode }) => {
  const torture = mode === 'torture';
  return {
    resolve: {
      // The queue from its source, so that the tests do not depend on a previous build.
      alias: { recado: fileURLToPath(new URL('../queue/src/index.ts', import.meta.url)) },
    },
    test: {
      include: [torture ? 'test/torture/**/*.test.ts' : 'test/**/*.test.ts'],
      exclude: [...configDefaults.exclude, ...(torture ? [] : ['test/torture/**'])],
      globalSetup: ['test/support/global-setup.ts'],
      testTimeout: torture ? 600_000 : 60_000,
      hookTimeout: 180_000,
      fileParallelism: !torture,
      maxWorkers: torture ? 1 : 4,
    },
  };
});
