const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')

const root = resolve(__dirname, '..')
const { main } = require('../package.json')
const successMarker = 'startup-smoke-passed'

async function checkRenderer(window, profile) {
  const rendererUrl = pathToFileURL(join(root, 'out/renderer/index.html')).href
  assert.equal(window.webContents.getURL(), rendererUrl)
  const result = await window.webContents.executeJavaScript(`(async () => {
    const api = window.easySpends
    if (!api) throw new Error('EasySpends preload API is missing')
    const [dashboard, categories, ledger, security] = await Promise.all([
      api.getDashboard(), api.getCategories(), api.getLedgerEntries(), api.getSecurityStatus()
    ])
    const rejectedPaths = await Promise.allSettled([
      api.createBackup('unselected.esb'), api.restoreBackup('unselected.esb')
    ])
    return {
      dashboard, categories, ledger, security,
      pathErrors: rejectedPaths.map((result) => result.status === 'rejected' ? result.reason.message : null)
    }
  })()`)

  const { dashboard, categories, ledger, security, pathErrors } = result
  assert.match(pathErrors[0] ?? '', /请先通过系统对话框选择备份位置/)
  assert.match(pathErrors[1] ?? '', /请先通过系统对话框选择要恢复的备份/)
  assert.deepEqual(dashboard.accounts.map(({ type, currency, balance_cents }) => [type, currency, balance_cents]), [
    ['cash', 'CNY', 0],
    ['bank', 'CNY', 0]
  ])
  assert.equal(categories.filter(({ type }) => type === 'expense').length, 8)
  assert.equal(categories.filter(({ type }) => type === 'income').length, 4)
  assert.equal(dashboard.transaction_count, 0)
  assert.deepEqual(ledger, [])
  assert.equal(security.encrypted, true)
  const databasePath = realpathSync(security.databasePath)
  assert.equal(databasePath, join(profile, 'easyspends.db'))
  const header = readFileSync(databasePath).subarray(0, 16)
  assert.equal(header.length, 16, 'Expected a SQLite database file in the temporary profile')
  assert.notDeepEqual(header, Buffer.from('SQLite format 3\0'), 'SQLite database is on disk in plaintext')
  console.log(JSON.stringify({
    status: 'passed',
    entry: main,
    electron: process.versions.electron,
    arch: process.arch,
    abi: process.versions.modules,
    napi: process.versions.napi,
    seededAccounts: dashboard.accounts.length,
    seededCategories: categories.length,
    ledgerEntries: ledger.length,
    encrypted: security.encrypted
  }))
}

async function runProductionEntry() {
  const { app } = require('electron')
  const profile = realpathSync(process.env.EASYSPENDS_SMOKE_PROFILE)
  app.setName('EasySpends Regression')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)

  const failure = (error) => {
    console.error('Electron startup smoke failed:', error)
    app.exit(1)
  }
  process.on('unhandledRejection', failure)
  app.once('browser-window-created', (_, window) => {
    window.webContents.on('preload-error', (_event, _path, error) => failure(error))
    window.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame) failure(new Error(`Renderer load failed (${code}): ${description}`))
    })
    window.webContents.once('did-finish-load', () => {
      checkRenderer(window, profile).then(() => {
        writeFileSync(join(profile, successMarker), '')
        app.quit()
      }).catch(failure)
    })
  })

  await import(pathToFileURL(join(root, main)).href)
}

if (process.versions.electron) {
  runProductionEntry().catch((error) => {
    console.error('Electron startup smoke failed:', error)
    require('electron').app.exit(1)
  })
} else {
  const profile = mkdtempSync(join(tmpdir(), 'easyspends-startup-'))
  try {
    const env = { ...process.env, EASYSPENDS_SMOKE_PROFILE: profile }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    const result = spawnSync(require('electron'), [__filename, `--user-data-dir=${profile}`, '--hidden'], {
      cwd: root,
      env,
      stdio: 'inherit',
      timeout: 30_000,
      killSignal: 'SIGKILL'
    })
    if (result.error) throw result.error
    if (result.signal) throw new Error(`Electron exited with ${result.signal}`)
    if (result.status === 0) {
      assert.ok(existsSync(join(profile, successMarker)), 'Electron exited before renderer IPC was verified')
    }
    process.exitCode = result.status
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
}
