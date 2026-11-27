const assert = require('node:assert/strict')
const { realpathSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { app } = require('electron')
const { main } = require('../package.json')

const root = resolve(__dirname, '..')
const renderer = join(root, 'out/renderer/index.html')

async function seed() {
  const api = window.easySpends
  const security = await api.getSecurityStatus()
  if (!security.encrypted || (await api.getLedgerEntries()).length !== 0 || (await api.getImportHistory()).length !== 0) {
    throw new Error('Expected a new encrypted ledger')
  }
  const { month } = await api.getDashboard()
  const [account] = await api.getAccounts()
  const [category] = await api.getCategories('expense')
  await api.updateNotificationSettings({ budgetEnabled: false, anomalyEnabled: false, recurringEnabled: false })
  await api.saveBudget({ month, categoryId: category.id, limit: 50 })
  await api.createTransaction({ type: 'expense', amount: 5, accountId: account.id, categoryId: category.id, occurredAt: month + '-01', note: 'Manual fixture' })
  return { databasePath: security.databasePath, month }
}

async function exerciseRenderer(fixtures, month) {
  const api = window.easySpends
  const same = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
  }

  async function waitFor(read, label) {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      const result = read()
      if (result) return result
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  const button = (label, parent = document) => [...parent.querySelectorAll('button')].find((item) => item.textContent.trim() === label)
  const preview = () => document.querySelector('.import-preview-table')
  const dialog = () => document.querySelector('[role="dialog"]')
  const history = () => api.getImportHistory()
  const ledger = () => api.getLedgerEntries()
  const totals = async () => [(await api.getAccounts())[0].balance_cents, (await api.getBudgets(month)).total_spent_cents]
  const previewCounts = () => [...document.querySelectorAll('.import-summary strong')].map((node) => Number(node.textContent))
  const historyRow = (name, id) => [...document.querySelectorAll('.import-history-row')].find((row) =>
    row.querySelector('span')?.textContent === name && row.querySelector('small')?.textContent.startsWith('#' + id + ' ·'))

  async function selectFile(fixture, counts) {
    const select = await waitFor(() => document.querySelector('.import-controls select:not(:disabled)'), 'enabled source selector')
    select.value = fixture.source
    select.dispatchEvent(new Event('change', { bubbles: true }))
    // Let the renderer apply the new source before dispatching the file selection.
    await new Promise((resolve) => setTimeout(resolve, 0))
    const input = document.querySelector('.file-drop input')
    const sample = new File([fixture.content], fixture.fileName, { type: 'text/csv' })
    const transfer = new DataTransfer()
    transfer.items.add(sample)
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(preview, 'preview for ' + fixture.source)
    same(previewCounts(), counts, fixture.source + ' preview counts')
  }

  const automation = await waitFor(() => button('自动化中心'), 'automation navigation')
  automation.click()
  ;(await waitFor(() => button('账单导入'), 'bill import tab')).click()
  await waitFor(() => document.querySelector('.import-controls'), 'bill import controls')

  const counts = [[1, 1, 1], [1, 0, 1], [2, 0, 0]]
  const errors = ['日期格式无法识别', '无法判断收入或支出类型']
  const batches = []
  for (const [index, fixture] of fixtures.entries()) {
    const before = { history: await history(), ledger: await ledger(), totals: await totals() }
    await selectFile(fixture, counts[index])
    if (errors[index]) same(preview().textContent.includes(errors[index]), true, 'invalid row explanation')
    same({ history: await history(), ledger: await ledger(), totals: await totals() }, before, 'preview is read-only')
    button('取消预览').click()
    await waitFor(() => !preview(), 'preview cancellation')
    same({ history: await history(), ledger: await ledger(), totals: await totals() }, before, 'cancellation is read-only')

    await selectFile(fixture, counts[index])
    button('确认导入').click()
    await waitFor(() => !preview() && document.querySelector('[role="status"]')?.textContent.includes('导入完成'), 'confirmed import')
    const [batch] = await history()
    same([batch.file_name, batch.source, batch.status, batch.live_count], [fixture.fileName, fixture.source, 'completed', counts[index][0]], 'committed batch')
    await waitFor(() => historyRow(fixture.fileName, batch.id), 'history after import')
    batches.push(batch)
  }
  const importedTotals = await totals()
  same(importedTotals, [-250, 1250], 'totals after all imports')
  const [,, alipayBatch] = batches
  const alipay = fixtures[2]
  await selectFile(alipay, [0, 2, 0])
  same(button('确认导入').disabled, true, 'duplicate confirmation disabled')
  button('取消预览').click()
  await waitFor(() => !preview(), 'duplicate preview closed')

  const beforeRevoke = await ledger()
  const row = historyRow(alipay.fileName, alipayBatch.id)
  button('撤销批次', row).click()
  await waitFor(dialog, 'revocation dialog')
  for (const scope of ['#' + alipayBatch.id, '支付宝账单', alipay.fileName, '2 条流水']) {
    same(dialog().textContent.includes(scope), true, 'revocation confirmation scope')
  }
  button('取消', dialog()).click()
  await waitFor(() => !dialog(), 'cancelled revocation')
  same(await ledger(), beforeRevoke, 'cancelled revocation leaves ledger unchanged')

  button('撤销批次', row).click()
  await waitFor(dialog, 'reopened revocation dialog')
  button('确认撤销', dialog()).click()
  await waitFor(() => !dialog() && historyRow(alipay.fileName, alipayBatch.id)?.textContent.includes('已撤销 2 条'), 'revoked batch in history')
  const revokedTotals = await totals()
  same(revokedTotals, [-875, 875], 'totals after revocation')
  same(await ledger(), beforeRevoke.filter(({ note }) => !note.startsWith('支付宝')), 'other records unchanged')
  const [revoked] = await history()
  same([revoked.id, revoked.status, revoked.live_count, revoked.revoked_count], [alipayBatch.id, 'revoked', 0, 2], 'revocation audit fields')
  same(await api.revokeImportBatch(alipayBatch.id, 2), revoked, 'repeat revocation is safe')

  await selectFile(alipay, [2, 0, 0])
  button('确认导入').click()
  await waitFor(() => !preview() && document.querySelector('[role="status"]')?.textContent.includes('导入完成'), 'confirmed reimport')
  const reimportedTotals = await totals()
  same(reimportedTotals, importedTotals, 'totals after reimport')
  const [latest, original] = await history()
  same([latest.source, latest.live_count, original.id, original.status], ['alipay', 2, alipayBatch.id, 'revoked'], 'new batch and original audit history')
  return {
    formats: fixtures.map(({ source }) => source), previewAndCancelNoWrite: true, duplicateConfirmationDisabled: true,
    revocationScopeAndCancel: true, otherRecordsUnchanged: true, repeatedRevocationAndReimport: true,
    balanceAndBudgetCents: [importedTotals, revokedTotals, reimportedTotals]
  }
}

async function run() {
  const profile = realpathSync(process.argv[2])
  assert.equal(process.platform, 'darwin')
  assert.equal(app.runningUnderARM64Translation, false)
  assert.equal(app.commandLine.getSwitchValue('user-data-dir'), profile)
  app.setName('EasySpends Import Regression')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)

  const failure = (error) => {
    console.error('Electron bill import check failed:', error)
    app.exit(1)
  }
  process.on('unhandledRejection', failure)
  app.once('browser-window-created', (_, window) => {
    const contents = window.webContents
    contents.on('preload-error', (_event, _path, error) => failure(error))
    contents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
      if (mainFrame) failure(new Error(`Renderer load failed (${code}): ${description}`))
    })
    async function check() {
      assert.equal(contents.getURL(), pathToFileURL(renderer).href)
      const initial = await contents.executeJavaScript(`(${seed.toString()})()`)
      assert.equal(realpathSync(initial.databasePath), join(profile, 'easyspends.db'))
      await window.loadFile(renderer)
      const { importFixtures } = await import('./import-fixtures.mjs')
      const evidence = await contents.executeJavaScript(
        `(${exerciseRenderer.toString()})(${JSON.stringify(importFixtures(initial.month))}, ${JSON.stringify(initial.month)})`
      )
      console.log(JSON.stringify({ status: 'passed', phase: 'import-electron', entry: main, arch: process.arch, electron: process.versions.electron, ...evidence }))
      app.quit()
    }
    contents.once('did-finish-load', () => check().catch(failure))
  })
  await import(pathToFileURL(join(root, main)).href)
}

run().catch((error) => {
  console.error('Electron bill import check failed:', error)
  app.exit(1)
})
