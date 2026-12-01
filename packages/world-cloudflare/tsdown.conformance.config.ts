import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['test/conformance-world.ts'],
  outDir: '.conformance',
  dts: false,
  format: 'esm',
});
