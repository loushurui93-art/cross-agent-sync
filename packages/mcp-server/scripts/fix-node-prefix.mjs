/**
 * Build post-fix: esbuild externalizes `node:sqlite` as bare `sqlite`,
 * which Node does NOT expose as a builtin. Restore the prefix in the
 * bundle. Idempotent; fails loudly when the bundle is missing.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const distDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const dist = join(distDir, 'start.js')
let code = readFileSync(dist, 'utf8')
const fixed = code
  .replace(/from(\s*)(["'])sqlite\2/g, 'from$1$2node:sqlite$2')
  .replace(/require\((["'])sqlite\1\)/g, 'require($1node:sqlite$1)')
if (fixed !== code) {
  writeFileSync(dist, fixed, 'utf8')
  console.log('fix-node-prefix: restored node: prefix for sqlite')
} else {
  console.log('fix-node-prefix: nothing to fix')
}

writeFileSync(join(distDir, 'package.json'), '{"type":"module"}\n', 'utf8')
console.log('fix-node-prefix: wrote dist/package.json')
