const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

const project = resolve(__dirname, '..')

async function main() {
  assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--node-only'))
  const nodeOnly = process.argv[2] === '--node-only'
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'easyspends-security-')))
  try {
    symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'), 'dir')
    const { build } = await import('vite')
    const bundle = join(root, 'security-service-smoke.cjs')
    await build({
      configFile: false,
      logLevel: 'error',
      build: {
        outDir: root,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: join(__dirname, 'security-service-smoke.mjs'),
          formats: ['cjs'],
          fileName: () => 'security-service-smoke.cjs'
        },
        rollupOptions: {
          external: (id) => id.startsWith('node:') || id === 'electron' || id === 'better-sqlite3-multiple-ciphers'
        }
      }
    })
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL

    const run = (executable, args, phase) => {
      const result = spawnSync(executable, args, { cwd: project, env, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' })
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
      if (result.error) throw result.error
      assert.equal(result.signal, null, `${phase} exited with signal ${result.signal}`)
      assert.equal(result.status, 0, `${phase} exited with code ${result.status}`)
      const results = result.stdout.split('\n').filter((line) => line.startsWith('{"status":"passed"'))
      assert.equal(results.length, 1, `${phase} did not report its assertions`)
      const evidence = JSON.parse(results[0])
      assert.equal(evidence.phase, phase)
      assert.equal(evidence.keyStorage, executable === process.execPath ? 'substitute-random-key' : 'macos-keychain')
    }

    const nodeRoot = join(root, 'node')
    mkdirSync(nodeRoot)
    run(process.execPath, [bundle, nodeRoot, 'round-trip'], 'round-trip')
    if (nodeOnly) return

    const hostRoot = join(root, 'host')
    const electronProfile = join(hostRoot, 'electron')
    mkdirSync(electronProfile, { recursive: true })
    for (const phase of ['round-trip', 'process-restart']) {
      run(require('electron'), [bundle, hostRoot, phase, `--user-data-dir=${electronProfile}`], phase)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
