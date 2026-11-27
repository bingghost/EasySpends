const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')
const { main } = require('../package.json')

const root = resolve(__dirname, '..')
const rendererUrl = pathToFileURL(join(root, 'out/renderer/index.html')).href
const log = (event, data) => console.log(JSON.stringify({ event, ...data }))

// All figures are integer cents. The work date follows the host's calendar so
// each posting belongs to the current month and is included in as-of-today assets.
const expected = {
  // [A balance, B balance], [income, expense, net], [limit, used, remaining], net worth, ledger rows
  empty:        [[0, 0],        [0, 0, 0],          [0, 0, 0],        0,     0],
  accounts:     [[10000, 2500], [0, 0, 0],          [0, 0, 0],        12500, 0],
  budget:       [[10000, 2500], [0, 0, 0],          [4500, 0, 4500],  12500, 0],
  manual:       [[12750, 2500], [4575, 1825, 2750], [4500, 1825, 2675], 15250, 2],
  corrected:    [[12205, 2500], [4575, 2370, 2205], [4500, 2370, 2130], 14705, 2],
  transferred:  [[9180, 5525],  [4575, 2370, 2205], [4500, 2370, 2130], 14705, 3],
  imported:     [[8415, 5525],  [4575, 3135, 1440], [4500, 3135, 1365], 13940, 4],
  revoked:      [[9180, 5525],  [4575, 2370, 2205], [4500, 2370, 2130], 14705, 3],
  recurring:    [[9180, 5180],  [4575, 2715, 1860], [4500, 2715, 1785], 14360, 4],
  adjusted:     [[9180, 5180],  [4575, 2715, 1860], [3200, 2715, 485], 14360, 4],
  changed:      [[9055, 5180],  [4575, 2840, 1735], [2800, 2840, -40], 14235, 5],
  restored:     [[9180, 5180],  [4575, 2715, 1860], [3200, 2715, 485], 14360, 4]
}
const accounts = ['验收钱包 A', '验收钱包 B']
const categories = ['验收日常支出', '验收日常收入']
const fixtureName = 'core-synthetic.csv'

async function waitFor(read, label, timeout = 8_000) {
  const deadline = Date.now() + timeout
  do {
    const result = await read()
    if (result) return result
    await delay(75)
  } while (Date.now() < deadline)
  throw new Error('等待超时：' + label)
}

// Runs in the normal renderer world. All writes use React controls. IPC reads
// are an independent check of the amounts and persisted records behind the UI.
function rendererActions(action, ...args) {
  const api = window.easySpends
  const find = (selector, label, scope = 'body') =>
    [...(document.querySelector(scope)?.querySelectorAll(selector) ?? [])].find((node) =>
      node.textContent.trim() === label || node.getAttribute('title') === label)
  const field = (label, scope) => [...(document.querySelector(scope)?.querySelectorAll('label') ?? [])]
    .find((item) => (item.querySelector('strong') ?? item.querySelector('span'))?.textContent === label)
    ?.querySelector('input,select')
  const selectValue = (select, option) => [...select.options].find((item) =>
    item.textContent === option || item.textContent.startsWith(option + ' · '))?.value
  const amount = (node) => {
    const text = node?.textContent?.replaceAll(',', '').trim() ?? ''
    const match = /^([+-]?)\s*([¥￥])\s*(-?\d+)(?:\.(\d{1,2}))?$/.exec(text)
    if (!match) return null
    const [, sign, , whole, fraction] = match
    const cents = Math.abs(Number(whole)) * 100 + Number((fraction ?? '').padEnd(2, '0'))
    return whole.startsWith('-') || sign === '-' ? -cents : cents
  }

  switch (action) {
    case 'text':
      return document.querySelector(args[0])?.textContent.trim() ?? ''
    case 'findText':
      return [...document.querySelectorAll(args[0])].some((node) => node.textContent.includes(args[1]))
    case 'click': {
      const [label, scope] = args
      const button = find('button', label, scope)
      if (!button || button.disabled) return false
      button.click()
      return true
    }
    case 'nav': {
      const button = [...document.querySelectorAll('.sidebar .nav-item')].find((node) =>
        node.querySelector('span')?.textContent === args[0])
      if (!button) return false
      button.click()
      return true
    }
    case 'value':
      return field(args[0], args[1])?.value ?? null
    case 'fill': {
      const [label, value, scope, byOption] = args
      const input = field(label, scope)
      if (!input || input.disabled) return false
      if (input.type === 'checkbox') {
        if (input.checked !== value) input.click()
        return true
      }
      const next = byOption ? selectValue(input, value) : value
      if (next === undefined) return false
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, next)
      input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
      return true
    }
    case 'file': {
      const input = document.querySelector('.file-drop input')
      const transfer = new DataTransfer()
      transfer.items.add(new File([args[1]], args[0], { type: 'text/csv' }))
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    }
    case 'clickLedgerEdit': {
      const row = [...document.querySelectorAll('.ledger-row')].find((node) =>
        node.querySelector('.ledger-entry-main strong')?.textContent === args[0])
      const button = row?.querySelector('button[title="编辑流水"]')
      if (!button) return false
      button.click()
      return true
    }
    case 'metrics':
      return [...document.querySelectorAll(args[0])].map((node) => amount(node.querySelector('strong')))
    case 'ledgerCount':
      return document.querySelector('.ledger-list, .empty-state') ? document.querySelectorAll('.ledger-row').length : null
    case 'accountBalances': {
      const rows = [...document.querySelectorAll('.account-management-row')]
      return args[0].map((name) => amount(rows.find((row) =>
        row.querySelector('.account-management-main strong')?.textContent === name)
        ?.querySelector('.account-management-balance')))
    }
    case 'security':
      return api.getSecurityStatus()
    case 'desktop':
      return api.getDesktopNotificationStatus()
    case 'notificationSettings':
      return api.getNotificationSettings()
    case 'addDueRule':
      return Promise.all([api.getAccounts(), api.getCategories('expense')]).then(([accounts, categories]) =>
        api.saveRecurringRule({ name: '验收恢复待处理规则', type: 'expense', amount: 9.87, accountId: accounts[0].id,
          categoryId: categories[0].id, dayOfMonth: Number(args[0].slice(-2)), nextRunOn: args[0], isEnabled: true }))
    case 'removeDueRule':
      return api.deleteRecurringRule(args[0])
    case 'snapshot': {
      const [names, month] = args
      return Promise.all([
        api.getAccounts(), api.getDashboard(), api.getBudgets(month), api.getAssetAnalytics(),
        api.getLedgerEntries(), api.getCategories(), api.getCashflowChart(),
        api.getImportHistory(), api.getRecurringRules(), api.getNotificationHistory()
      ]).then(([listed, dashboard, budget, assets, ledger, categories, chart, imports, rules, events]) => ({
        totals: [
          names.map((name) => listed.find((item) => item.name === name)?.balance_cents ?? 0),
          [dashboard.income_cents, dashboard.expense_cents, dashboard.net_cents],
          [budget.total_limit_cents, budget.total_spent_cents, budget.total_remaining_cents],
          assets.net_worth_cents,
          ledger.length
        ],
        month: dashboard.month,
        asOf: assets.as_of_date,
        dashboardBalances: dashboard.accounts.map(({ name, balance_cents }) => [name, balance_cents]),
        fixtureAccounts: listed.filter(({ name }) => names.includes(name)).map(({ name, opening_balance_cents }) => [name, opening_balance_cents]),
        fixtureCategories: categories.filter(({ name }) => name.startsWith('验收')).map(({ name, type }) => [name, type]).sort(),
        assets: [assets.total_assets_cents, assets.total_liabilities_cents, assets.net_worth_trend.at(-1).net_worth_cents],
        chart: chart.points.filter(({ key }) => key === month).map(({ income_cents, expense_cents }) => [income_cents, expense_cents]),
        ledger: ledger.map(({ id, entry_type, origin, amount_cents, occurred_at, note, account_name, category_name, from_account_name, to_account_name }) =>
          ({ id, type: entry_type, origin, amount: amount_cents, date: occurred_at, note, account: account_name, category: category_name, from: from_account_name, to: to_account_name })),
        imports: imports.map(({ status, live_count, revoked_count }) => [status, live_count, revoked_count]),
        rules: rules.map(({ name, next_run_on, last_run_at }) => [name, next_run_on, Boolean(last_run_at)]),
        events: events.map(({ event_type, title, body }) => [event_type, title, body])
      }))
    }
    default:
      throw new Error('未知界面操作 ' + action)
  }
}

function createDriver(window, today) {
  const contents = window.webContents
  const month = today.slice(0, 7)
  const evaluate = (action, ...args) => {
    assert.equal(contents.getURL(), rendererUrl)
    return contents.executeJavaScript('(' + rendererActions.toString() + ')(...' + JSON.stringify([action, ...args]) + ')', true)
  }
  const click = (label, scope = 'body') => waitFor(() => evaluate('click', label, scope), label)
  const nav = (label) => waitFor(() => evaluate('nav', label), '导航 ' + label)
  const fill = (scope, label, value, byOption = false) =>
    waitFor(() => evaluate('fill', label, value, scope, byOption), '填写 ' + label)
  const text = (selector, content) => waitFor(async () => {
    const actual = await evaluate('text', selector)
    return actual.includes(content) && actual
  }, content)
  const closeModal = async () => waitFor(async () => {
    const error = await evaluate('text', '.modal-card .form-error')
    if (error) throw new Error(error)
    return !(await evaluate('text', '.modal-card'))
  }, '提交后关闭表单')
  const snapshot = () => evaluate('snapshot', accounts, month)

  async function compareUi(label, read, wanted) {
    let actual
    try {
      await waitFor(async () => {
        actual = await read()
        return JSON.stringify(actual) === JSON.stringify(wanted)
      }, label)
    } catch (error) {
      if (actual === undefined) throw error
      assert.deepEqual(actual, wanted, label)
    }
    return actual
  }

  async function reconcile(step) {
    const actual = await snapshot()
    const wanted = expected[step]
    log('preload-reconciliation', { step, expected: wanted, actual: actual.totals })
    assert.deepEqual(actual.totals, wanted, step)
    assert.equal(actual.month, month, '主进程当前账期')
    assert.equal(actual.asOf, today, '资产估值日期')
    assert.deepEqual(actual.chart, [wanted[1].slice(0, 2)], '收支趋势排除转账')
    assert.deepEqual(actual.assets, [wanted[3], 0, wanted[3]], '资产、负债与趋势末值')
    assert.equal(actual.dashboardBalances.reduce((sum, [, balance]) => sum + balance, 0), wanted[3])
    assert.ok(actual.ledger.every(({ date }) => date === today), '所有合成流水使用本机日期')
    if (step !== 'empty') {
      assert.deepEqual(actual.fixtureAccounts, [[accounts[0], 10000], [accounts[1], 2500]])
      assert.deepEqual(actual.fixtureCategories, [[categories[0], 'expense'], [categories[1], 'income']].sort())
    }

    const ui = {}
    await nav('总览')
    ui.cashflow = await compareUi('总览收支', () => evaluate('metrics', '.summary-row .metric-card'), wanted[1])
    if (step !== 'empty') {
      await nav('账户管理')
      ui.balances = await compareUi('账户余额', () => evaluate('accountBalances', accounts), wanted[0])
    }
    await nav('预算规划')
    ui.budget = await compareUi('预算汇总', () => evaluate('metrics', '.budget-summary-card'), wanted[2])
    await nav('财务分析')
    ui.assets = await compareUi('财务分析', () => evaluate('metrics', '.asset-metric-card'), [wanted[3], wanted[3], 0])
    await nav('收支明细')
    ui.ledgerRows = await compareUi('流水条数', () => evaluate('ledgerCount'), wanted[4])
    ui.chart = await compareUi('收支趋势合计', () => evaluate('metrics', '.chart-total-row > span'), wanted[1])
    log('ui-reconciliation', { step, actual: ui })
    return actual
  }

  async function transaction(type, amount, note) {
    const scope = '.modal-card'
    await click('记一笔', '.topbar')
    await click(type, scope)
    assert.equal(await evaluate('value', '日期', scope), today, '新记账默认使用本机日期')
    await fill(scope, '金额', amount)
    await fill(scope, '分类', categories[type === '支出' ? 0 : 1], true)
    await fill(scope, '账户', accounts[0], true)
    await fill(scope, '备注', note)
    await click('保存记录', scope)
    await closeModal()
  }

  async function budget(amount, create = false) {
    const scope = '.budget-modal'
    await nav('预算规划')
    await click(create ? '设置预算' : '编辑预算', '.budgets-page')
    if (create) await fill(scope, '支出分类', categories[0], true)
    await fill(scope, '每月预算上限', amount)
    await click(create ? '保存预算' : '保存修改', scope)
    await closeModal()
  }

  return { evaluate, click, nav, fill, text, closeModal, snapshot, reconcile, transaction, budget }
}

async function useLedger(ui, today, checkNativeNotification) {
  const { evaluate, click, nav, fill, text, closeModal, snapshot, reconcile, transaction, budget } = ui
  const initial = await reconcile('empty')
  assert.equal(initial.dashboardBalances.length, 2)
  assert.ok(initial.dashboardBalances.every(([, balance]) => balance === 0))
  assert.deepEqual([initial.imports, initial.rules, initial.events], [[], [], []])
  await nav('收支明细')
  await text('.empty-state', '还没有收支记录')
  log('ui', { step: 'first-open', seededZeroBalanceAccounts: 2, ledgerEmpty: true })

  await nav('账户管理')
  for (const [index, opening] of ['100.00', '25.00'].entries()) {
    await click('新建账户', '.accounts-page')
    await fill('.account-modal', '账户名称', accounts[index])
    await fill('.account-modal', '期初余额', opening)
    await click('创建账户', '.account-modal')
    await closeModal()
    await waitFor(() => evaluate('findText', '.account-management-row', accounts[index]), accounts[index])
  }

  await nav('收支分类')
  for (const [index, type] of ['支出分类', '收入分类'].entries()) {
    await click('新建分类', '.category-page')
    await click(type, '.category-modal')
    await fill('.category-modal', '分类名称', categories[index])
    await click('创建分类', '.category-modal')
    await closeModal()
    await waitFor(() => evaluate('findText', '.category-row', categories[index]), categories[index])
  }
  await reconcile('accounts')
  await budget('45.00', true)
  await reconcile('budget')

  await nav('自动化中心')
  await click('本地通知', '.automation-tabs')
  await fill('.notification-settings', '预算超支提醒', false)
  await fill('.notification-settings', '大额支出异常', false)
  await fill('.notification-settings', '周期记账完成', true)
  await click('保存通知设置', '.notification-settings')
  await waitFor(async () => {
    const settings = await evaluate('notificationSettings')
    return !settings.budget_enabled && !settings.anomaly_enabled && settings.recurring_enabled === 1
  }, '合成账本的通知配置')

  await transaction('收入', '45.75', '合成手工收入')
  await transaction('支出', '18.25', '合成待更正支出')
  const manual = await reconcile('manual')
  const original = manual.ledger.find(({ note }) => note === '合成待更正支出')
  assert.equal(original.amount, 1825)
  await nav('收支明细')
  await waitFor(() => evaluate('clickLedgerEdit', original.note), '编辑手工流水')
  assert.equal(await evaluate('value', '金额', '.modal-card'), '18.25')
  await fill('.modal-card', '金额', '23.70')
  await fill('.modal-card', '备注', '合成已更正支出')
  await click('保存更正', '.modal-card')
  await closeModal()
  const corrected = await reconcile('corrected')
  assert.deepEqual(corrected.ledger.find(({ note }) => note === '合成已更正支出'),
    { ...original, amount: 2370, note: '合成已更正支出' })

  await nav('账户管理')
  await click('账户转账', '.accounts-page')
  assert.equal(await evaluate('value', '日期', '.transfer-modal'), today, '新转账默认使用本机日期')
  await fill('.transfer-modal', '转出账户', accounts[0], true)
  await fill('.transfer-modal', '转入账户', accounts[1], true)
  await fill('.transfer-modal', '转账金额', '30.25')
  await fill('.transfer-modal', '备注', '合成内部转账')
  await click('确认转账', '.transfer-modal')
  await closeModal()
  const transferred = await reconcile('transferred')
  const transfer = transferred.ledger.find(({ type }) => type === 'transfer')
  assert.deepEqual([transfer.from, transfer.to, transfer.amount, transfer.note], [...accounts, 3025, '合成内部转账'])

  await nav('自动化中心')
  await click('账单导入', '.automation-tabs')
  await fill('.import-controls', '导入到账户', accounts[0], true)
  await fill('.import-controls', '默认支出分类', categories[0], true)
  await fill('.import-controls', '默认收入分类', categories[1], true)
  await evaluate('file', fixtureName, 'date,amount,type,note,id\n' + today + ',-7.65,expense,合成导入支出,core-1\n')
  await text('.import-preview-table', '待导入')
  assert.deepEqual((await snapshot()).ledger, transferred.ledger, '导入预览未写账')
  await click('确认导入', '.import-summary')
  await text('.import-history-row', '撤销批次')
  const imported = await reconcile('imported')
  assert.deepEqual(imported.imports, [['completed', 1, 0]])
  const importRow = imported.ledger.find(({ origin }) => origin === 'import')
  assert.deepEqual([importRow.amount, importRow.account, importRow.category], [765, accounts[0], categories[0]])

  await nav('自动化中心')
  await click('账单导入', '.automation-tabs')
  await click('撤销批次', '.import-history-row')
  await text('[role="dialog"]', fixtureName)
  await text('[role="dialog"]', '1 条流水')
  await click('确认撤销', '[role="dialog"]')
  await text('.import-history-row', '已撤销 1 条')
  const revoked = await reconcile('revoked')
  assert.deepEqual(revoked.ledger, transferred.ledger)
  assert.deepEqual(revoked.imports, [['revoked', 0, 1]])

  await nav('自动化中心')
  await click('新增规则', '.automation-heading-actions')
  await fill('.automation-modal', '规则名称', '合成周期账单')
  await fill('.automation-modal', '金额', '3.45')
  await fill('.automation-modal', '账户', accounts[1], true)
  await fill('.automation-modal', '支出分类', categories[0], true)
  await fill('.automation-modal', '每月执行日', String(Number(today.slice(-2))))
  await fill('.automation-modal', '下次执行日期', today)
  await fill('.automation-modal', '备注', '合成周期支出')
  await click('保存规则', '.automation-modal')
  await closeModal()
  await text('.automation-rule-row', '合成周期账单')
  await click('立即执行到期规则', '.automation-heading-actions')
  await text('.automation-section [role="status"]', '本次新增 1 笔流水')
  await text('.automation-rule-row', '最近运行成功')
  await click('立即执行到期规则', '.automation-heading-actions')
  await text('.automation-section [role="status"]', '本次新增 0 笔流水')
  await click('本地通知', '.automation-tabs')
  await text('.notification-history-row', '周期记账已执行')
  const nativeOutcome = await checkNativeNotification()
  const recurring = await reconcile('recurring')
  assert.equal(recurring.rules.length, 1)
  assert.equal(recurring.rules[0][2], true)
  assert.ok(recurring.rules[0][1] > today)
  assert.deepEqual(recurring.events.map(([type]) => type), ['recurring'])
  const recurringRow = recurring.ledger.find(({ origin }) => origin === 'recurring')
  assert.deepEqual([recurringRow.amount, recurringRow.account, recurringRow.category, recurringRow.note],
    [345, accounts[1], categories[0], '合成周期支出 · 自动记账'])

  await budget('32.00')
  return { saved: await reconcile('adjusted'), nativeOutcome }
}

async function runElectron(phase, directory) {
  const { app, dialog, Menu, Notification } = require('electron')
  const profile = realpathSync(directory)
  assert.equal(process.platform, 'darwin')
  assert.equal(app.runningUnderARM64Translation, false)
  assert.equal(app.commandLine.getSwitchValue('user-data-dir'), profile)
  assert.match(profile, /\/easyspends-core-[^/]+$/)
  const backupPath = join(profile, 'core-synthetic.esb')
  const fixturePath = join(profile, 'acceptance-snapshot.json')
  const fresh = phase === 'write'
  const fixture = fresh ? null : JSON.parse(readFileSync(fixturePath, 'utf8'))
  const today = fresh ? new Date().toLocaleDateString('sv-SE') : fixture.today
  assert.equal(today, new Date().toLocaleDateString('sv-SE'), '宿主跨了本机零点，请重新验收')
  app.setName('EasySpends Core Acceptance')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)

  // Supply deterministic answers at the native dialog boundary. All IPC path
  // checks, file encryption, replacement and renderer refresh are production code.
  const dialogCalls = []
  const answer = (name, window, options, title, result) => {
    assert.equal(window.webContents.getURL(), rendererUrl)
    assert.equal(options.title, title)
    assert.equal(phase, name === 'save' ? 'write' : 'restore')
    dialogCalls.push(name)
    log('native-dialog-answer', { phase, dialog: name, suppliedByTest: true })
    return Promise.resolve(result)
  }
  dialog.showSaveDialog = (window, options) =>
    answer('save', window, options, '备份 EasySpends 数据', { canceled: false, filePath: backupPath })
  dialog.showOpenDialog = (window, options) =>
    answer('open', window, options, '选择 EasySpends 加密备份', { canceled: false, filePaths: [backupPath] })
  dialog.showMessageBox = (window, options) => {
    assert.equal(options.buttons[0], '恢复并重启数据层')
    return answer('confirm', window, options, '恢复 EasySpends 数据', { response: 0, checkboxChecked: false })
  }

  // Keep the real native menu and click the item installed by the app in this
  // process. Window close, hide and reopen are handled by the production app.
  let trayOpen
  const buildMenu = Menu.buildFromTemplate
  Menu.buildFromTemplate = function (template) {
    const menu = buildMenu.call(this, template)
    if (menu.items.some(({ label }) => label === '打开 EasySpends')) {
      trayOpen = template.find(({ label }) => label === '打开 EasySpends').click
    }
    return menu
  }

  const failure = (error) => {
    console.error('Core acceptance (' + phase + ') failed:', error)
    app.exit(1)
  }
  process.on('unhandledRejection', failure)
  app.once('browser-window-created', (_, window) => {
    const contents = window.webContents
    contents.on('preload-error', (_event, _path, error) => failure(error))
    contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame) failure(new Error('生产界面加载失败 ' + code + ' ' + description))
    })
    contents.on('render-process-gone', (_event, details) => failure(new Error('Renderer exited: ' + details.reason)))
    contents.on('console-message', (event) => {
      log('renderer-console', { phase, level: event.level, message: event.message, line: event.lineNumber })
    })

    async function check() {
      await waitFor(() => window.isVisible(), '实际桌面窗口首次可见')
      const ui = createDriver(window, today)
      const security = await ui.evaluate('security')
      assert.equal(security.keyStorage, 'macos-keychain')
      assert.equal(security.encrypted, true)
      assert.equal(realpathSync(security.databasePath), join(profile, 'easyspends.db'))
      log('production-startup', { phase, entry: main, renderer: 'out/renderer/index.html',
        electron: process.versions.electron, arch: process.arch, keyStorage: security.keyStorage, visible: true, today })

      if (phase === 'write') {
        const seenIds = new Set((await Notification.getHistory()).map(({ id }) => id))
        const { saved, nativeOutcome } = await useLedger(ui, today, async () => {
          const status = await waitFor(async () => {
            const current = await ui.evaluate('desktop')
            return ['accepted', 'failed', 'unsupported'].includes(current.state) && current
          }, '原生桌面通知返回状态', 15_000)

          if (status.state === 'accepted') {
            const feedback = await ui.text('.desktop-notification-status', '系统已接收最近的桌面通知')
            const delivered = await waitFor(async () => (await Notification.getHistory()).find(({ id, title, body }) =>
              !seenIds.has(id) && title === '周期记账已执行' && body.includes('1 笔周期记账流水')), 'macOS 通知中心收到合成周期通知')
            log('desktop-notification', { phase, state: status.state, delivered: true, feedback })
            Notification.remove(delivered.id)
            return 'delivered'
          }

          const feedback = await ui.text('.desktop-notification-status',
            status.state === 'failed' ? '桌面通知发送失败' : '当前系统环境不支持桌面通知')
          log('desktop-notification', { phase, ...status, delivered: false, feedback,
            affected: 'macOS 桌面通知，应用内周期事件已显示' })
          if (status.state === 'failed') {
            assert.ok(status.reason && feedback.includes(status.reason), '界面应呈现实际系统错误')
            // macOS can localize UNErrorCodeNotificationsNotAllowed as just the domain and code.
            assert.match(status.reason, /UNErrorDomain\s*(?:error|错误)\s*1\b|notif.*not allowed|not authorized|not authorised|authorization|permission|sign(?:ed|ing|ature)|not supported|denied|不允许|未授权|权限|签名|不支持/i,
              '桌面通知失败必须有原生权限或桌面环境证据')
          }
          return 'native-limitation-with-visible-feedback'
        })

        const dueRule = await ui.evaluate('addDueRule', today)
        await ui.nav('设置')
        await ui.click('一键备份', '.settings-actions')
        await ui.text('.settings-message.success', '加密备份已保存')
        const magic = Buffer.from('EASYSPENDS-BACKUP-V1\0')
        const bytes = statSync(backupPath).size
        assert.ok(bytes > magic.length + 28)
        assert.deepEqual(readFileSync(backupPath).subarray(0, magic.length), magic)
        assert.deepEqual(dialogCalls, ['save'])
        log('ui', { step: 'backup', file: 'core-synthetic.esb', bytes, encryptedContainer: true })
        await ui.evaluate('removeDueRule', dueRule.id)

        await ui.transaction('支出', '1.25', '合成备份后支出')
        await ui.budget('28.00')
        const changed = await ui.reconcile('changed')
        await ui.nav('预算规划')
        await ui.text('.budget-row.exceeded', '已超支')

        assert.equal(typeof trayOpen, 'function', '应用已创建托盘打开菜单')
        const contentsId = contents.id
        window.close()
        assert.equal(window.isDestroyed(), false)
        assert.equal(window.isVisible(), false)
        trayOpen()
        await waitFor(() => window.isVisible(), '托盘重新打开真实窗口')
        assert.equal(window.webContents.id, contentsId)
        await ui.text('.budget-row.exceeded', '已超支')
        assert.deepEqual(await ui.reconcile('changed'), changed)
        log('ui', { step: 'tray-reopen', hiddenAfterClose: true, reopenedSameWindow: true, ledgerRetained: true })
        writeFileSync(fixturePath, JSON.stringify({ today, saved, changed, nativeOutcome, dueRuleId: dueRule.id }))
      }

      if (phase === 'restore') {
        assert.deepEqual(await ui.reconcile('changed'), fixture.changed, '独立重启保留备份之后的真实修改')
        log('ui', { step: 'restart-before-restore', ledgerAndSettingsRetained: true })
        const contentsId = contents.id
        await ui.nav('设置')
        await ui.click('恢复备份', '.settings-actions')
        await ui.text('.settings-message.success', '备份恢复成功')
        assert.equal(window.webContents.id, contentsId)
        assert.equal(window.isVisible(), true)
        assert.deepEqual(dialogCalls, ['open', 'confirm'])
        const restored = await ui.reconcile('restored')
        assert.ok(restored.rules.some(([name, date, wasRun]) =>
          name === '验收恢复待处理规则' && date === today && !wasRun), '恢复操作应保留备份中尚未执行的周期规则')
        await ui.evaluate('removeDueRule', fixture.dueRuleId)
        assert.deepEqual(await ui.reconcile('restored'), fixture.saved, '恢复后的账本、预算、流水、周期和通知')
        await ui.nav('收支明细')
        await ui.text('.ledger-stat-row', '4 条流水')
        await ui.text('.ledger-list', '合成已更正支出')
        assert.equal(await ui.evaluate('findText', '.ledger-row', '合成备份后支出'), false)
        const protection = readdirSync(profile).filter((name) => /^easyspends-pre-restore-.*\.db$/.test(name))
        assert.equal(protection.length, 1)
        const header = readFileSync(join(profile, protection[0])).subarray(0, 16)
        assert.equal(header.length, 16)
        assert.notDeepEqual(header, Buffer.from('SQLite format 3\0'))
        log('ui', { step: 'restore', refreshedExistingWindow: true, backupSnapshotMatched: true,
          preRestoreEncryptedCopy: true, nativeOutcome: fixture.nativeOutcome })
      }

      if (phase === 'verify') {
        assert.deepEqual(await ui.reconcile('restored'), fixture.saved, '独立重启保留恢复结果')
        log('ui', { step: 'restart-after-restore', restoredSnapshotRetained: true, nativeOutcome: fixture.nativeOutcome })
      }

      writeFileSync(join(profile, phase + '.ok'), '')
      log('phase-complete', { phase })
      app.quit()
    }

    contents.once('did-finish-load', () => check().catch(failure))
  })
  await import(pathToFileURL(join(root, main)).href)
}

function runHost() {
  assert.equal(process.platform, 'darwin', '此检查需要可运行 GUI Electron 的 macOS 宿主')
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'easyspends-core-')))
  try {
    const binary = require('electron')
    const env = { ...process.env }
    delete env.ELECTRON_RENDERER_URL
    delete env.ELECTRON_RUN_AS_NODE
    log('fixture-expectations', { unit: 'cents', columns: ['balances', 'income-expense-net', 'budget-limit-used-remaining', 'netWorth', 'ledgerRows'], expected })
    log('fixture-artifacts', { profile, backup: 'core-synthetic.esb', snapshot: 'acceptance-snapshot.json', cleanup: 'on exit', logs: 'stdout/stderr' })
    for (const phase of ['write', 'restore', 'verify']) {
      const result = spawnSync(binary, [__filename, phase, profile, '--user-data-dir=' + profile], {
        cwd: root, env, stdio: 'inherit', timeout: 85_000, killSignal: 'SIGKILL'
      })
      log('child-exit', { phase, code: result.status, signal: result.signal, error: result.error?.code })
      if (result.error) throw result.error
      assert.equal(result.signal, null, 'Electron 被宿主终止')
      assert.equal(result.status, 0, 'Electron 阶段失败：' + phase)
      assert.equal(readFileSync(join(profile, phase + '.ok'), 'utf8'), '', 'Electron 提前退出')
    }
    const { nativeOutcome } = JSON.parse(readFileSync(join(profile, 'acceptance-snapshot.json'), 'utf8'))
    log('core-acceptance', { status: 'passed', nativeOutcome, uiLedgerCentsMatched: true, twoIndependentRestarts: true })
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
}

if (process.versions.electron) {
  const [phase, directory] = process.argv.slice(2)
  assert.ok(['write', 'restore', 'verify'].includes(phase))
  runElectron(phase, directory).catch((error) => {
    console.error(error)
    require('electron').app.exit(1)
  })
} else if (require.main === module) {
  runHost()
} else {
  module.exports = { rendererActions }
}
