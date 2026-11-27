import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { closeDatabase, openDatabase, verifyDatabaseIntegrity } from '../electron/database/connection'
import { AccountsRepository } from '../electron/database/repositories/accounts-repository'
import { BudgetsRepository } from '../electron/database/repositories/budgets-repository'
import { CategoriesRepository } from '../electron/database/repositories/categories-repository'
import { NotificationsRepository } from '../electron/database/repositories/notifications-repository'
import { RecurringRepository } from '../electron/database/repositories/recurring-repository'
import { TransactionsRepository } from '../electron/database/repositories/transactions-repository'
import { NotificationService } from '../electron/domain/notification-service'
import { RecurringService, recurringLocalDate } from '../electron/domain/recurring-service'

const profile = process.argv[2]
assert.ok(profile)
const key = randomBytes(32).toString('base64url')
function open(filename = 'easyspends.db') {
  const { database } = openDatabase(profile, filename, key, 'unavailable')
  const accounts = new AccountsRepository(database)
  const categories = new CategoriesRepository(database)
  const transactions = new TransactionsRepository(database)
  return {
    database, accounts, categories, transactions,
    service: new RecurringService(database, new RecurringRepository(database), accounts, categories, transactions)
  }
}

process.env.TZ = 'Asia/Bangkok'
assert.equal(recurringLocalDate(new Date('2026-02-27T18:00:00Z')), '2026-02-28')
process.env.TZ = 'America/Los_Angeles'
assert.equal(recurringLocalDate(new Date('2026-02-28T02:00:00Z')), '2026-02-27')

let context = open()
const [account, otherAccount] = context.accounts.list()
const [category] = context.categories.list('expense')
const fixture = { name: 'Synthetic month-end', type: 'expense', amount: 12.34, accountId: account.id, categoryId: category.id, dayOfMonth: 31, nextRunOn: '2028-01-31' }
const enabled = context.service.save(fixture)
const paused = context.service.save({ ...fixture, name: 'Synthetic paused', isEnabled: false })
assert.deepEqual(context.service.runDue('2028-01-31').results.map(({ occurred_at }) => occurred_at), ['2028-01-31'])
closeDatabase(context.database)
context = open()
const { service, database, transactions } = context
try {
  const catchup = service.runDue('2028-04-30')
  assert.equal(catchup.failed, 0)
  const catchupDates = catchup.results.map(({ occurred_at }) => occurred_at)
  assert.deepEqual(catchupDates, ['2028-02-29', '2028-03-31', '2028-04-30'])
  assert.equal(service.list().find(({ id }) => id === enabled.id).next_run_on, '2028-05-31')
  assert.equal(service.list().find(({ id }) => id === paused.id).next_run_on, '2028-01-31')
  assert.equal(service.runDue('2028-04-30', true).results.length, 0)
  assert.throws(() => service.save({ ...fixture, id: enabled.id, nextRunOn: '2028-04-29' }), /已处理月份/)
  assert.equal(transactions.list().length, 4)

  service.save({ ...fixture, id: paused.id })
  const resumedDates = service.runDue('2028-02-29', false, paused.id).results.map(({ occurred_at }) => occurred_at)
  assert.deepEqual(resumedDates, ['2028-01-31', '2028-02-29'])
  service.save({ ...fixture, id: paused.id, nextRunOn: '2028-03-31', isEnabled: false })

  const failed = service.save({ ...fixture, name: 'Synthetic write failure', accountId: otherAccount.id, nextRunOn: '2029-01-31' })
  const healthy = service.save({ ...fixture, name: 'Synthetic independent rule', nextRunOn: '2029-02-28' })
  service.save({ ...fixture, id: enabled.id, nextRunOn: '2028-05-31', isEnabled: false })
  // Fail after both inserts, when the second cursor is saved. The savepoint must undo both periods.
  database.exec(`
    CREATE TEMP TRIGGER fixture_recurring_cursor_failure BEFORE UPDATE OF next_run_on ON recurring_rules
    WHEN OLD.id = ${failed.id} AND NEW.next_run_on = '2029-03-31'
    BEGIN SELECT RAISE(ABORT, 'synthetic cursor failure'); END;
  `)
  const mixed = service.runDue('2029-02-28')
  assert.equal(mixed.failed, 1)
  assert.deepEqual(mixed.results.map(({ rule_id }) => rule_id), [healthy.id])
  let failedState = service.list().find(({ id }) => id === failed.id)
  assert.equal(failedState.next_run_on, '2029-01-31')
  assert.equal(failedState.last_run_at, null)
  assert.ok(failedState.last_failure_at)
  assert.match(failedState.last_run_error, /请重试/)
  assert.equal(transactions.list().filter(({ account_id }) => account_id === otherAccount.id).length, 0)
  database.exec('DROP TRIGGER fixture_recurring_cursor_failure')
  const reopened = open()
  try {
    assert.deepEqual(reopened.service.list().find(({ id }) => id === failed.id), failedState)
    assert.deepEqual(reopened.service.runDue('2029-02-28'), { results: [], failed: 0 })
  } finally {
    closeDatabase(reopened.database)
  }

  const notifications = new NotificationsRepository(database)
  let publishAttempts = 0
  const notificationService = new NotificationService(notifications, new BudgetsRepository(database), {
    publish() { publishAttempts += 1; throw new Error('synthetic desktop notification unavailable') }
  })
  notificationService.notifyRecurring(mixed.results)
  const retry = service.runDue('2029-02-28', true, failed.id)
  assert.equal(retry.failed, 0)
  const retryDates = retry.results.map(({ occurred_at }) => occurred_at)
  assert.deepEqual(retryDates, ['2029-01-31', '2029-02-28'])
  notificationService.notifyRecurring(retry.results)
  notificationService.notifyRecurring(retry.results)
  notificationService.notifyRecurring(service.runDue('2029-02-28', true, failed.id).results)
  assert.equal(publishAttempts, 2)
  assert.equal(notifications.list(20).length, 2)
  assert.equal(transactions.list().filter(({ account_id }) => account_id === otherAccount.id).length, 2)
  failedState = service.list().find(({ id }) => id === failed.id)
  assert.equal(failedState.next_run_on, '2029-03-31')
  assert.equal(failedState.last_run_error, null)
  assert.ok(failedState.last_run_at)
  const disabled = service.runDue('2029-03-31', true, failed.id)
  notificationService.updateSettings({ recurringEnabled: false })
  notificationService.notifyRecurring(disabled.results)
  assert.equal(disabled.results.length, 1)
  assert.equal(notifications.list(20).length, 2)
  verifyDatabaseIntegrity(database)

  let legacy = open('legacy.db')
  const old = legacy.service.save(fixture)
  legacy.service.runDue('2028-01-31')
  legacy.database.exec(`
    ALTER TABLE recurring_rules DROP COLUMN last_run_error;
    ALTER TABLE recurring_rules DROP COLUMN last_failure_at;
    ALTER TABLE recurring_rules DROP COLUMN last_processed_month;
    DELETE FROM schema_migrations WHERE version = 8;
  `)
  closeDatabase(legacy.database)
  legacy = open('legacy.db')
  try {
    const [rule] = legacy.service.list()
    assert.deepEqual([rule.last_processed_month, rule.next_run_on], ['2028-01', '2028-02-29'])
    assert.equal(legacy.transactions.list().length, 1)
    assert.deepEqual(legacy.service.runDue('2028-01-31'), { results: [], failed: 0 })
    assert.throws(() => legacy.service.save({ ...fixture, id: old.id }), /已处理月份/)
    verifyDatabaseIntegrity(legacy.database)
  } finally {
    closeDatabase(legacy.database)
  }
  console.log(JSON.stringify({
    status: 'passed', phase: 'recurring-service', arch: process.arch, localDayBoundary: true, catchupDates,
    pausedCursor: '2028-01-31', resumedDates, cursorFailureRolledBack: true, failureSurvivesReopen: true, healthyRulePosted: true, retryDates,
    retryNextRun: failedState.next_run_on, notificationEvents: 2, unavailablePublisherAttempts: publishAttempts,
    disabledNotifications: true, legacyCursorPreserved: true, integrityCheck: 'ok'
  }))
} finally {
  closeDatabase(database)
}
