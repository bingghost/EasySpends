const assert = require('node:assert/strict')
const { readFileSync, realpathSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { app, Menu } = require('electron')
const { main } = require('../package.json')

const project = resolve(__dirname, '..')
const rendererUrl = pathToFileURL(join(project, 'out/renderer/index.html')).href
const lastDay = (offset) => {
  const now = new Date()
  return new Date(now.getFullYear(), now.getMonth() + offset + 1, 0).toLocaleDateString('sv-SE')
}

async function waitFor(read, label, timeout = 8_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await read()
    if (result) return result
    await delay(150)
  }
  throw new Error('Timed out waiting for ' + label)
}

async function seed(firstDate) {
  const api = window.easySpends
  const [account, failureAccount] = await api.getAccounts()
  const [category] = await api.getCategories('expense')
  const draft = { type: 'expense', amount: 1.23, accountId: account.id, categoryId: category.id, dayOfMonth: 31, nextRunOn: firstDate }
  await api.updateNotificationSettings({ budgetEnabled: false, anomalyEnabled: false, recurringEnabled: true })
  await api.saveRecurringRule({ ...draft, name: 'Fixture restart', note: 'fixture restart' })
  await api.saveRecurringRule({ ...draft, name: 'Fixture paused', note: 'fixture paused', isEnabled: false })
  await api.saveRecurringRule({ ...draft, name: 'Fixture failure', note: 'fixture failure', accountId: failureAccount.id })
  await api.archiveAccount(failureAccount.id)
  return { draft, failureAccountId: failureAccount.id, ledgerCount: (await api.getLedgerEntries()).length }
}

async function inspect() {
  const api = window.easySpends
  const rules = (await api.getRecurringRules()).map(({ name, next_run_on, last_run_error, last_run_at, is_enabled }) =>
    [name, { next: next_run_on, error: last_run_error, lastSuccess: last_run_at, enabled: is_enabled }])
  const ledger = (await api.getLedgerEntries({ limit: 100 })).map(({ origin, occurred_at, amount_cents, note }) =>
    ({ origin, occurred_at, amount_cents, note }))
  const notifications = (await api.getNotificationHistory(20)).map(({ event_type, dedupe_key, body }) =>
    ({ type: event_type, key: dedupe_key, body }))
  return { rules: Object.fromEntries(rules), ledger, notifications }
}

async function runProductionEntry() {
  const [directory, phase] = process.argv.slice(2, 4)
  const profile = realpathSync(directory)
  assert.ok(['recurring-electron-seed', 'recurring-electron-restart'].includes(phase))
  assert.equal(process.platform, 'darwin')
  assert.equal(app.runningUnderARM64Translation, false)
  assert.equal(app.commandLine.getSwitchValue('user-data-dir'), profile)
  app.setName('EasySpends Recurring Regression')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)

  // Capture the callback attached to the real native tray menu so the check can invoke it without a mouse.
  let reopenFromTray
  const buildMenu = Menu.buildFromTemplate
  Menu.buildFromTemplate = function (template) {
    const item = template.find(({ label }) => label === '打开 EasySpends')
    if (item) reopenFromTray = item.click
    return buildMenu.call(this, template)
  }

  const fixturePath = join(profile, 'recurring-fixture.json')
  const failure = (error) => {
    console.error(phase + ' failed:', error)
    app.exit(1)
  }
  process.on('unhandledRejection', failure)

  app.once('browser-window-created', (_, window) => {
    const contents = window.webContents
    contents.on('preload-error', (_event, _path, error) => failure(error))
    contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame) failure(new Error('Renderer load failed (' + code + ') ' + description))
    })
    const evaluate = (callback, ...args) => {
      assert.equal(contents.getURL(), rendererUrl)
      return contents.executeJavaScript('(' + callback.toString() + ')(' + args.map((arg) => JSON.stringify(arg)).join(',') + ')')
    }
    const state = () => evaluate(inspect)
    const row = (name) => evaluate((name) =>
      [...document.querySelectorAll('.automation-rule-row')].find((element) =>
        element.querySelector('.automation-rule-title strong')?.textContent === name)?.textContent, name)
    const complete = (evidence) => {
      console.log(JSON.stringify({ status: 'passed', phase, entry: main, arch: process.arch, electron: process.versions.electron, ...evidence }))
      app.quit()
    }

    async function check() {
      const security = await evaluate(() => window.easySpends.getSecurityStatus())
      assert.equal(security.encrypted, true)
      assert.equal(realpathSync(security.databasePath), join(profile, 'easyspends.db'))

      if (phase === 'recurring-electron-seed') {
        const fixture = await evaluate(seed, lastDay(-2))
        assert.equal(fixture.ledgerCount, 0)
        writeFileSync(fixturePath, JSON.stringify(fixture))
        complete({ pendingFrom: fixture.draft.nextRunOn, ledgerBeforeRestart: 0, encrypted: true })
        return
      }

      const { draft, failureAccountId } = JSON.parse(readFileSync(fixturePath))
      const localToday = new Date().toLocaleDateString('sv-SE')
      const scheduled = [draft.nextRunOn, lastDay(-1), lastDay(0), lastDay(1)]
      const dates = [...new Set(scheduled)].filter((date) => date <= localToday).sort()
      const next = scheduled.find((date) => date > localToday)
      assert.ok(dates.length >= 2 && next)
      const postings = (snapshot, label) => snapshot.ledger.filter(({ note }) => note === label + ' · 自动记账')
        .map(({ origin, amount_cents, occurred_at }) => {
          assert.equal(origin, 'recurring')
          assert.equal(amount_cents, 123)
          return occurred_at
        }).sort()

      const restarted = await state()
      assert.deepEqual(postings(restarted, 'fixture restart'), dates)
      assert.equal(restarted.rules['Fixture restart'].next, next)
      assert.equal(restarted.rules['Fixture paused'].next, draft.nextRunOn)
      assert.equal(restarted.rules['Fixture paused'].enabled, 0)
      assert.equal(restarted.ledger.length, dates.length)
      assert.equal(restarted.rules['Fixture failure'].next, draft.nextRunOn)
      assert.match(restarted.rules['Fixture failure'].error, /账户不可用/)
      assert.equal(restarted.notifications.length, 1)

      await waitFor(() => evaluate(() => {
        const button = [...document.querySelectorAll('nav button')].find((item) => item.querySelector('span')?.textContent === '自动化中心')
        button?.click()
        return Boolean(button)
      }), 'automation navigation')
      assert.match(await waitFor(() => row('Fixture failure'), 'rendered failure'), /最近运行失败.*账户不可用.*重试/)
      assert.equal(window.isVisible(), true)
      assert.equal(typeof reopenFromTray, 'function')
      window.close()
      assert.equal(window.isDestroyed(), false)
      assert.equal(window.isVisible(), false)

      await evaluate((draft, day) => window.easySpends.saveRecurringRule({
        ...draft, name: 'Fixture tray timer', note: 'fixture tray timer', nextRunOn: day
      }), draft, localToday)
      const timer = await waitFor(async () => {
        const snapshot = await state()
        return snapshot.rules['Fixture tray timer']?.lastSuccess && snapshot
      }, 'production minute timer while hidden', 72_000)
      assert.equal(window.isVisible(), false)
      assert.deepEqual(postings(timer, 'fixture tray timer'), [localToday])
      assert.equal(timer.notifications.length, 2)
      assert.ok(timer.rules['Fixture tray timer'].next > localToday)

      reopenFromTray()
      await waitFor(() => window.isVisible(), 'window reopened from tray')
      const timerText = await waitFor(() => row('Fixture tray timer'), 'visible timer outcome without a reload')
      assert.match(timerText, /最近运行成功/)
      assert.ok(timerText.includes(timer.rules['Fixture tray timer'].next))

      await evaluate((id) => window.easySpends.restoreAccount(id), failureAccountId)
      const clicked = await evaluate(() => {
        const failed = [...document.querySelectorAll('.automation-rule-row')].find((row) => row.textContent.includes('Fixture failure'))
        const retry = [...(failed?.querySelectorAll('button') ?? [])].find((button) => button.textContent === '重试')
        retry?.click()
        return Boolean(retry)
      })
      assert.equal(clicked, true)
      const recoveredText = await waitFor(async () => {
        const value = await row('Fixture failure')
        return value?.includes('最近运行成功') && value
      }, 'visible retry success')
      assert.ok(recoveredText.includes(next))
      assert.doesNotMatch(recoveredText, /重试|最近运行失败/)
      const recovered = await state()
      assert.deepEqual(postings(recovered, 'fixture failure'), dates)
      assert.equal(recovered.notifications.length, 3)

      const concurrent = await evaluate(async (draft, day) => {
        const api = window.easySpends
        await api.saveRecurringRule({ ...draft, name: 'Fixture concurrent', note: 'fixture concurrent', nextRunOn: day })
        const requests = await Promise.all([api.runRecurringDue(), api.runRecurringDue()])
        return [requests.map((rows) => rows.length), (await api.runRecurringDue()).length]
      }, draft, localToday)
      assert.deepEqual(concurrent, [[1, 0], 0])
      const final = await state()
      assert.deepEqual(postings(final, 'fixture concurrent'), [localToday])
      assert.deepEqual(postings(final, 'fixture restart'), dates)
      assert.deepEqual(postings(final, 'fixture failure'), dates)
      assert.equal(final.ledger.length, dates.length * 2 + 2)
      assert.equal(final.notifications.length, 4)
      assert.equal(new Set(final.notifications.map(({ key }) => key)).size, 4)
      assert.ok(final.notifications.every(({ type }) => type === 'recurring'))
      complete({
        startupCatchupDates: dates, nextRun: next, pausedCursor: draft.nextRunOn,
        failureVisible: true, failedCursor: restarted.rules['Fixture failure'].next,
        hiddenWindowTimer: true, timerPostingDate: localToday, timerNextRun: timer.rules['Fixture tray timer'].next,
        visibleAfterTrayOpen: true, retryDates: dates, concurrentResults: concurrent,
        finalLedgerCount: final.ledger.length, uniqueNotificationEvents: final.notifications.length, encrypted: true
      })
    }
    contents.once('did-finish-load', () => check().catch(failure))
  })
  await import(pathToFileURL(join(project, main)).href)
}

runProductionEntry().catch((error) => {
  console.error('Electron recurring check failed:', error)
  app.exit(1)
})
