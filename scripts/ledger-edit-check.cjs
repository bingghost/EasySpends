const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

const project = resolve(__dirname, '..')

async function main() {
  const mode = process.argv[2]
  assert.ok(process.argv.length === 2 || (process.argv.length === 3 && mode === '--node-only'))
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'easyspends-ledger-')))
  try {
    symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'), 'dir')
    const serviceProfile = join(root, 'service')
    const hostProfile = join(root, 'electron')
    mkdirSync(serviceProfile)
    mkdirSync(hostProfile)

    const { build } = await import('vite')
    const bundle = join(root, 'ledger-service-smoke.cjs')
    await build({
      configFile: false,
      logLevel: 'error',
      build: {
        outDir: root,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: join(__dirname, 'ledger-service-smoke.mjs'),
          formats: ['cjs'],
          fileName: () => 'ledger-service-smoke.cjs'
        },
        rollupOptions: {
          external: (id) => id.startsWith('node:') || id === 'better-sqlite3-multiple-ciphers'
        }
      }
    })

    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    const run = (executable, args, expectedPhases) => {
      const result = spawnSync(executable, args, { cwd: project, env, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL' })
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
      if (result.error) throw result.error
      assert.equal(result.signal, null, `Check exited with signal ${result.signal}`)
      assert.equal(result.status, 0, `Check exited with code ${result.status}`)
      const phases = result.stdout.split('\n').filter((line) => line.startsWith('{"status":"passed"'))
        .map((line) => JSON.parse(line).phase)
      assert.deepEqual(phases, expectedPhases)
    }

    run(process.execPath, [bundle, serviceProfile], ['service-edit', 'service-reopen'])
    if (mode === '--node-only') return

    const electron = require('electron')
    for (const phase of ['electron-edit', 'electron-restart']) {
      run(electron, [join(__dirname, 'ledger-electron-smoke.cjs'), hostProfile, phase, `--user-data-dir=${hostProfile}`, '--hidden'], [phase])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error('Ledger edit regression failed:', error)
  process.exitCode = 1
})
