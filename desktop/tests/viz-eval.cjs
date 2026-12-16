// fask-viz model benchmark launcher: bundles tests/viz-eval/eval.ts and runs it with the given arguments.
const { buildSync } = require('esbuild')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const dir = mkdtempSync(join(tmpdir(), 'fask-viz-eval-'))
try {
  const output = join(dir, 'eval.cjs')
  buildSync({
    entryPoints: [join(__dirname, 'viz-eval', 'eval.ts')],
    outfile: output,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    loader: { '.md': 'text', '.json': 'json' },
    define: { DESKTOP_DIR: JSON.stringify(join(__dirname, '..')) }
  })
  const result = spawnSync(process.execPath, [output, ...process.argv.slice(2)], { stdio: 'inherit' })
  process.exitCode = result.status ?? 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
