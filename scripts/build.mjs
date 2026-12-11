#!/usr/bin/env node
/**
 * build.mjs — one-command build for dsh-auto-flip.
 *
 * Steps (portable across Linux / macOS / Windows):
 *   1. npm install (--legacy-peer-deps, no audit for speed)
 *   2. link the dsh host @deepseek-ai devDependencies (junction/symlink)
 *   3. typecheck (tsc --noEmit)
 *   4. bundle (npx tsdown)
 *   5. verify artifacts (lib/index.js + lib/index.d.ts exist)
 *
 * Manually, the same steps are:
 *   npm install --legacy-peer-deps
 *   python scripts/link_deps.py
 *   npx tsdown
 */
import { spawnSync } from 'node:child_process'
import { existsSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const isWin = process.platform === 'win32'

function run(cmd, args, opts = {}) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`)
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: isWin,
    ...opts,
  })
  if (res.status !== 0) {
    console.error(`[build] command failed (${res.status}): ${cmd} ${args.join(' ')}`)
    process.exit(res.status ?? 1)
  }
}

// 1) install deps
run('npm', ['install', '--legacy-peer-deps', '--no-audit', '--no-fund'])

// 2) link host devDependencies
const py = isWin ? 'python' : 'python3'
run(py, [join(root, 'scripts', 'link_deps.py')])

// 3) typecheck
if (existsSync(join(root, 'node_modules', 'typescript', 'bin', 'tsc'))) {
  run(join(root, 'node_modules', '.bin', isWin ? 'tsc.cmd' : 'tsc'), ['--noEmit'])
} else {
  run('npx', ['tsc', '--noEmit'])
}

// 4) bundle
run('npx', ['tsdown'])

// 4b) tsdown emits ESM as `.mjs` / `.d.mts` by default; the package manifest
//     exposes `lib/index.js` + `lib/index.d.ts`. Alias the artifacts so the
//     `"type":"module"` ESM bundle is served under the declared names.
import { copyFileSync } from 'node:fs'
for (const [src, dst] of [
  ['lib/index.mjs', 'lib/index.js'],
  ['lib/index.d.mts', 'lib/index.d.ts'],
]) {
  if (existsSync(join(root, src)) && !existsSync(join(root, dst))) {
    copyFileSync(join(root, src), join(root, dst))
    console.log(`[build] aliased ${src} -> ${dst}`)
  }
}

// 5) verify
for (const file of ['lib/index.js', 'lib/index.d.ts']) {
  if (!existsSync(join(root, file))) {
    console.error(`[build] missing artifact: ${file}`)
    process.exit(1)
  }
}
console.log('\n[build] OK — artifacts in lib/')