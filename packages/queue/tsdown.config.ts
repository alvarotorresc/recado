import { existsSync } from 'node:fs';
import { defineConfig } from 'tsdown';

// The output stays flat in dist/, so `../sql/` resolves the same from src/ and from dist/.
const entry = Object.fromEntries(
  ['index', 'prisma', 'cli']
    .filter((name) => existsSync(new URL(`./src/${name}.ts`, import.meta.url)))
    .map((name) => [name, `src/${name}.ts`]),
);

export default defineConfig({
  entry,
  format: ['esm', 'cjs'],
  platform: 'node',
  target: 'node22.12',
  dts: true,
  // Provides __dirname in ESM and import.meta.url in CommonJS.
  shims: true,
  fixedExtension: false,
  clean: true,
  // CommonJS is shipped on purpose.
  checks: { legacyCjs: false },
});
