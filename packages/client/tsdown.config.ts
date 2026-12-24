import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  platform: 'node',
  target: 'node22.12',
  dts: true,
  fixedExtension: false,
  clean: true,
  // CommonJS is shipped on purpose.
  checks: { legacyCjs: false },
});
