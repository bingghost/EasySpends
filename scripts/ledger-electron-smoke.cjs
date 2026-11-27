const assert = require('node:assert/strict')
const { readFileSync, realpathSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { app } = require('electron')
const { main } = require('../package.json')

const root = resolve(__dirname, '..')
const rendererUrl = pathToFileURL(join(root, 'out/renderer/index.html')).href

// Run inside the production renderer. Fixture setup and queries use the real preload API.
async function exerciseRenderer(phase, expected) {
  const api = window.easySpends
  const same = (actual, wanted, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
      throw new Error(`${label}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`)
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
  const rowWith = (note) => [...document.querySelectorAll('.ledger-row')].find((row) => row.textContent.includes(note))
  const editButton = (row) => row?.querySelector('button[aria-label="编辑流水"]')
  const dialog = () => document.querySelector('[role="dialog"]')
  const navigate = async (label) => {
    const button = await waitFor(() => [...document.querySelectorAll('nav button')].find((item) => item.querySelector('span')?.textContent === label), label)
    button.click()
  }
  const clickDialogButton = (label) => {
    const button = [...dialog().querySelectorAll('button')].find((item) => item.textContent.trim() === label)
    same(Boolean(button), true, label)
    button.click()
  }
  const field = (label) => [...dialog().querySelectorAll('label')].find((item) => item.querySelector('span')?.textContent === label).querySelector('input, select')
  async function setField(input, value) {
    const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, String(value))
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const readFields = () => ['金额', '日期', '账户', '分类', '备注'].map((label) => field(label).value)
  const money = (amount) => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', maximumFractionDigits: 2 }).format(amount)
  const ledger = () => api.getLedgerEntries({ limit: 500 })
  const checkReloaded = async () => {
    const entries = await ledger()
    same(entries.length, expected.entryCount, 'Ledger row count after restart')
    for (const [id, note, fields] of expected.transactions) {
      const entry = entries.find((row) => row.source === 'transaction' && row.id === id)
      same([entry?.note, entry?.amount_cents, entry?.occurred_at, entry?.account_id, entry?.category_id], [note, ...fields], 'Saved transaction after restart')
    }
    await navigate('收支明细')
    for (const [, note] of expected.transactions) {
      await waitFor(() => editButton(rowWith(note)), 'editable row after restart')
    }
    same((await api.getBudgets(expected.previous)).total_spent_cents, 2345, 'Budget after restart')
    same((await api.getDashboard()).income_cents, 3200, 'Income after restart')
    same((await api.getCashflowChart()).points.find(({ key }) => key === expected.previous).expense_cents, 2345, 'Cashflow after restart')
    same((await api.getAccounts()).map(({ balance_cents }) => balance_cents), expected.balances, 'Balances after restart')
    return { sameTransactionsAfterRestart: true, balancesCents: expected.balances, previousBudgetCents: 2345 }
  }
  if (phase === 'electron-restart') {
    const security = await api.getSecurityStatus()
    same(security.encrypted, true, 'Encrypted profile after restart')
    return { databasePath: security.databasePath, evidence: await checkReloaded() }
  }
  if (phase === 'sources') {
    await navigate('收支明细')
    await waitFor(() => document.querySelectorAll('.ledger-row').length === 5, 'all fixture sources')
    return [['import', 'Fixture import'], ['recurring', '周期自动记账'], ['transfer', 'Fixture transfer']]
      .filter(([, label]) => rowWith(label) && !editButton(rowWith(label)))
      .map(([source]) => source)
  }
  if (phase === 'seed') {
    const security = await api.getSecurityStatus()
    same(security.encrypted, true, 'Encrypted profile')

    const [first, second] = await api.getAccounts()
    const [oldCategory, newCategory] = await api.getCategories('expense')
    const [incomeCategory] = await api.getCategories('income')
    const { month: current, transaction_count: initialCount } = await api.getDashboard()
    same(initialCount, 0, 'New fixture ledger')
    const previous = (await api.getCashflowChart()).points.at(-2).key
    const initialDate = current + '-01'
    const changedDate = previous + '-02'
    const originalNote = 'Fixture expense before edit'
    const correctedNote = 'Fixture expense after edit'
    const incomeNote = 'Fixture income before edit'
    const correctedIncomeNote = 'Fixture income after edit'

    await api.updateNotificationSettings({ budgetEnabled: false, anomalyEnabled: false, recurringEnabled: false })
    await api.saveBudget({ month: current, categoryId: oldCategory.id, limit: 50 })
    await api.saveBudget({ month: previous, categoryId: newCategory.id, limit: 50 })
    await api.createTransaction({ type: 'expense', amount: 12.5, accountId: first.id, categoryId: oldCategory.id, occurredAt: initialDate, note: originalNote })
    await api.createTransaction({ type: 'income', amount: 30, accountId: first.id, categoryId: incomeCategory.id, occurredAt: initialDate, note: incomeNote })
    const original = (await ledger()).find(({ note }) => note === originalNote)
    const originalIncome = (await ledger()).find(({ note }) => note === incomeNote)

    return { databasePath: security.databasePath, editorInput: {
      previous, oldCategory, newCategory, first, second, original, originalIncome,
      initialDate, changedDate, originalNote, correctedNote, incomeNote, correctedIncomeNote
    } }
  }

  const { previous, oldCategory, newCategory, first, second, original, originalIncome,
    initialDate, changedDate, originalNote, correctedNote, incomeNote, correctedIncomeNote } = expected
  const openEditor = async (note) => {
    const button = await waitFor(() => editButton(rowWith(note)), 'manual edit button')
    button.click()
    await waitFor(dialog, 'transaction dialog')
  }

  await navigate('收支明细')
  await openEditor(originalNote)
  same(readFields(), ['12.50', initialDate, String(first.id), String(oldCategory.id), originalNote], 'Expense prefill')
  await setField(field('备注'), 'Fixture cancelled change')
  clickDialogButton('取消')
  await waitFor(() => !dialog(), 'closed dialog')
  same((await ledger()).find(({ id }) => id === original.id), original, 'Cancel leaves row untouched')

  await openEditor(originalNote)
  await setField(field('金额'), '0.001')
  clickDialogButton('保存更正')
  await waitFor(() => dialog()?.querySelector('[role="alert"]')?.textContent.includes('金额超出可处理范围'), 'validation from main process')
  same((await ledger()).find(({ id }) => id === original.id), original, 'Invalid form leaves row untouched')
  await setField(field('金额'), '23.45')
  await setField(field('日期'), changedDate)
  await setField(field('账户'), second.id)
  await setField(field('分类'), newCategory.id)
  await setField(field('备注'), correctedNote)
  clickDialogButton('保存更正')
  await waitFor(() => !dialog() && rowWith(correctedNote), 'refreshed corrected ledger row')
  same(rowWith(correctedNote).querySelector('.ledger-entry-amount').textContent, '-' + money(23.45), 'Refreshed ledger amount')
  same(rowWith(correctedNote).querySelector('.ledger-entry-main span').textContent, `${newCategory.name} · ${second.name}`, 'Refreshed ledger classification')
  same((await ledger()).filter(({ source }) => source === 'transaction').length, 2, 'No duplicate on save')

  await navigate('账户管理')
  const accountBalances = () => [...document.querySelectorAll('.account-management-row')].map((row) => row.querySelector('.account-management-balance').textContent)
  await waitFor(() => accountBalances().includes(money(-23.45)), 'refreshed account balances')
  same(accountBalances(), [money(30), money(-23.45)], 'Rendered account balances')

  await navigate('预算规划')
  const budgetSpent = () => document.querySelectorAll('.budget-summary-card strong')[1]?.textContent
  await waitFor(() => budgetSpent() === money(0), 'old period budget cleared in UI')
  await setField(document.querySelector('.month-picker input'), previous)
  await waitFor(() => budgetSpent() === money(23.45), 'new period budget refreshed in UI')

  await navigate('收支明细')
  await openEditor(incomeNote)
  same(readFields(), ['30.00', initialDate, String(first.id), String(originalIncome.category_id), incomeNote], 'Income prefill')
  await setField(field('金额'), '32')
  await setField(field('备注'), correctedIncomeNote)
  clickDialogButton('保存更正')
  await waitFor(() => !dialog() && rowWith(correctedIncomeNote), 'refreshed corrected income')
  const chartTotals = [...document.querySelectorAll('.chart-total-row strong')].map((element) => element.textContent)
  same(chartTotals, [money(32), money(23.45), money(8.55)], 'Rendered cashflow totals')
  const dashboard = await api.getDashboard()
  same([dashboard.income_cents, dashboard.expense_cents], [3200, 0], 'Current month dashboard')
  const points = (await api.getCashflowChart()).points
  same(points.slice(-2).map(({ income_cents, expense_cents }) => [income_cents, expense_cents]), [[0, 2345], [3200, 0]], 'Both cashflow periods')

  const transactions = [
    [original.id, correctedNote, [2345, changedDate, second.id, newCategory.id]],
    [originalIncome.id, correctedIncomeNote, [3200, initialDate, first.id, originalIncome.category_id]]
  ]
  for (const [id, note, fields] of transactions) {
    const entry = (await ledger()).find((row) => row.id === id)
    same([entry?.note, entry?.amount_cents, entry?.occurred_at, entry?.account_id, entry?.category_id], [note, ...fields], 'Corrected record')
  }

  // Keep import and transfer out of the verified budget month. Start the recurring fixture today to generate exactly one period.
  const oldDate = '2001-01-01'
  const recurring = await api.saveRecurringRule({ name: 'Fixture recurring', type: 'expense', amount: 1, accountId: first.id, categoryId: oldCategory.id, dayOfMonth: 1, nextRunOn: new Date().toLocaleDateString('sv-SE') })
  await api.runRecurringDue()
  await api.deleteRecurringRule(recurring.id)
  await api.importTransactions({ source: 'csv', fileName: 'fixture.csv', accountId: first.id, defaultExpenseCategoryId: oldCategory.id,
    content: 'date,amount,type,note,id\n2001-01-01,-2,expense,Fixture import,fixture-01' })
  await api.createTransfer({ fromAccountId: first.id, toAccountId: second.id, amount: 4, occurredAt: oldDate, note: 'Fixture transfer' })
  return { transactions, previous, entryCount: 5, balances: [2500, -1945], evidence: {
    expenseAndIncomePrefilled: true, cancelledAndInvalidNoWrite: true, sameRecords: true,
    balancesCentsBeforeOtherFixtures: [3200, -2345], currentIncomeCents: 3200, currentExpenseCents: 0,
    previousExpenseCents: 2345, budgetsCents: [0, 2345]
  } }
}

async function runProductionEntry() {
  const [directory, phase] = process.argv.slice(2, 4)
  const profile = realpathSync(directory)
  assert.equal(process.platform, 'darwin')
  assert.equal(app.runningUnderARM64Translation, false)
  assert.equal(app.commandLine.getSwitchValue('user-data-dir'), profile)
  assert.ok(phase === 'electron-edit' || phase === 'electron-restart')
  app.setName('EasySpends Ledger Regression')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)

  const expectedPath = join(profile, 'ledger-smoke-expected.json')
  const failure = (error) => {
    console.error(`Ledger ${phase} failed:`, error)
    app.exit(1)
  }
  process.on('unhandledRejection', failure)
  app.once('browser-window-created', (_, window) => {
    const contents = window.webContents
    contents.on('preload-error', (_event, _path, error) => failure(error))
    contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame) failure(new Error(`Renderer load failed (${code}): ${description}`))
    })

    const evaluate = async (check, ...args) => {
      assert.equal(contents.getURL(), rendererUrl)
      return contents.executeJavaScript(`(${check.toString()})(${args.map((arg) => JSON.stringify(arg)).join(',')})`)
    }
    async function check() {
      const expected = phase === 'electron-restart' ? JSON.parse(readFileSync(expectedPath, 'utf8')) : null
      const initial = await evaluate(exerciseRenderer, phase === 'electron-edit' ? 'seed' : phase, expected)
      assert.equal(realpathSync(initial.databasePath), join(profile, 'easyspends.db'))
      let evidence = initial.evidence
      if (phase === 'electron-edit') {
        await window.loadFile(join(root, 'out/renderer/index.html'))
        const edited = await evaluate(exerciseRenderer, phase, initial.editorInput)
        await window.loadFile(join(root, 'out/renderer/index.html'))
        const origins = await evaluate(exerciseRenderer, 'sources')
        assert.deepEqual(origins, ['import', 'recurring', 'transfer'])
        writeFileSync(expectedPath, JSON.stringify(edited))
        evidence = { ...edited.evidence, sourcesWithoutEditButton: origins }
      }
      console.log(JSON.stringify({ status: 'passed', phase, entry: main, arch: process.arch, electron: process.versions.electron, ...evidence }))
      app.quit()
    }
    contents.once('did-finish-load', () => check().catch(failure))
  })
  await import(pathToFileURL(join(root, main)).href)
}

runProductionEntry().catch((error) => {
  console.error('Ledger Electron check failed:', error)
  app.exit(1)
})
