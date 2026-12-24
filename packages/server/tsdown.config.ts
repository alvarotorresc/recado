import { defineConfig } from 'tsdown';

// The output stays flat in dist/, so `../sql/` resolves the same from src/ and from dist/.
export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22.12',
  fixedExtension: false,
  clean: true,
});
