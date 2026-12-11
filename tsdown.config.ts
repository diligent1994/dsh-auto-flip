import { defineConfig } from 'tsdown'

/**
 * Host-only plugin build: only the Node half (src/index.ts) is produced.
 * There is no browser/client side, so no `entry: { client }` entry and no
 * ModuleLoader banner/footer wrapper is needed.
 *
 * `@deepseek-ai/cordis` stays external (neverBundle) so the running dsh host
 * serves its own instance — exactly matching the deployed plugin SDK.
 */
export default defineConfig({
  entry: { index: 'src/index.ts' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  dts: true,
  clean: true,
  sourcemap: false,
  deps: {
    neverBundle: ['@deepseek-ai/cordis'],
  },
})