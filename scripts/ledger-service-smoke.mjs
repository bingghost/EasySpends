import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { closeDatabase, openDatabase, verifyDatabaseIntegrity } from '../electron/database/connection'
import { AccountsRepository } from '../electron/database/repositories/accounts-repository'
import { AnalyticsRepository } from '../electron/database/repositories/analytics-repository'
import { BudgetsRepository } from '../electron/database/repositories/budgets-repository'
import { CategoriesRepository } from '../electron/database/repositories/categories-repository'
import { ImportsRepository } from '../electron/database/repositories/imports-repository'
import { LedgerRepository } from '../electron/database/repositories/ledger-repository'
import { RecurringRepository } from '../electron/database/repositories/recurring-repository'
import { TransactionsRepository } from '../electron/database/repositories/transactions-repository'
import { TransfersRepository } from '../electron/database/repositories/transfers-repository'
import { FinanceService } from '../electron/domain/finance-service'
import { ImportService } from '../electron/domain/import-service'
import { RecurringService } from '../electron/domain/recurring-service'

const profile = process.argv[2]
assert.ok(profile)
const key = randomBytes(32).toString('base64url')
const open = () => {
  const { database } = openDatabase(profile, 'easyspends.db', key, 'unavailable')
  const accounts = new AccountsRepository(database)
  const categories = new CategoriesRepository(database)
  const transactions = new TransactionsRepository(database)
  return {
    database,
    finance: new FinanceService(database, accounts, categories, transactions, new TransfersRepository(database),
      new LedgerRepository(database), new BudgetsRepository(database), new AnalyticsRepository(database)),
    recurring: new RecurringService(database, new RecurringRepository(database), accounts, categories, transactions),
    imports: new ImportService(database, accounts, categories, transactions, new ImportsRepository(database))
  }
}

const { database, finance, recurring, imports } = open()
const [first, second] = finance.getAccounts()
const [oldCategory, newCategory, archivedCategory] = finance.getCategories('expense')
const [incomeCategory] = finance.getCategories('income')
const current = finance.getDashboard().month
const previous = finance.getCashflowChart().points.at(-2).key
const oldValues = { amount: 18.25, accountId: first.id, categoryId: oldCategory.id, occurredAt: current + '-01', note: 'Fixture expense' }
const newValues = { amount: 26.75, accountId: second.id, categoryId: newCategory.id, occurredAt: previous + '-02', note: 'Fixture corrected expense' }
const find = (service, note) => service.getLedgerEntries().find((entry) => entry.note === note)
function totals(service) {
  const dashboard = service.getDashboard()
  const balances = [first, second].map(({ id }) => service.getAccounts(true).find((account) => account.id === id).balance_cents)
  const periods = service.getCashflowChart().points
  return {
    balances,
    dashboardExpense: dashboard.expense_cents,
    dashboardIncome: dashboard.income_cents,
    periods: periods.slice(-2).map(({ income_cents, expense_cents }) => [income_cents, expense_cents]),
    budgets: [current, previous].map((month) => service.getBudgets(month).total_spent_cents)
  }
}

let corrected
let after
let origins
try {
  finance.saveBudget({ month: current, categoryId: oldCategory.id, limit: 50 })
  finance.saveBudget({ month: previous, categoryId: newCategory.id, limit: 50 })
  finance.createTransaction({ type: 'expense', ...oldValues })
  const original = find(finance, oldValues.note)
  const before = { balances: [-1825, 0], dashboardExpense: 1825, dashboardIncome: 0, periods: [[0, 0], [0, 1825]], budgets: [1825, 0] }
  assert.deepEqual(totals(finance), before)

  const archivedAccount = finance.createAccount({ name: 'Fixture archived account', type: 'cash', currency: 'CNY', openingBalance: 0 })
  finance.archiveAccount(archivedAccount.id)
  finance.archiveCategory(archivedCategory.id)
  for (const [id, values, pattern] of [
    [0, newValues, /正整数/],
    [999999, newValues, /不存在/],
    [original.id, { ...newValues, amount: 0 }, /金额/],
    [original.id, { ...newValues, amount: 0.001 }, /金额/],
    [original.id, { ...newValues, occurredAt: '' }, /日期/],
    [original.id, { ...newValues, occurredAt: '2026-02-30' }, /日期/],
    [original.id, { ...newValues, categoryId: incomeCategory.id }, /类型不匹配/],
    [original.id, { ...newValues, categoryId: archivedCategory.id }, /归档/],
    [original.id, { ...newValues, accountId: archivedAccount.id }, /归档/],
    [original.id, { ...newValues, accountId: 999999 }, /不存在/],
    [original.id, { ...newValues, note: 'x'.repeat(501) }, /备注/]
  ]) {
    assert.throws(() => finance.updateTransaction(id, values), pattern)
    assert.deepEqual(finance.getLedgerEntries(), [original])
    assert.deepEqual(totals(finance), before)
  }

  finance.updateTransaction(original.id, { ...newValues, type: 'income' })
  corrected = find(finance, newValues.note)
  assert.equal(finance.getLedgerEntries().length, 1)
  assert.deepEqual(
    [corrected.id, corrected.created_at, corrected.entry_type, corrected.amount_cents, corrected.account_id, corrected.category_id, corrected.occurred_at],
    [original.id, original.created_at, 'expense', 2675, second.id, newCategory.id, newValues.occurredAt]
  )
  after = { balances: [0, -2675], dashboardExpense: 0, dashboardIncome: 0, periods: [[0, 2675], [0, 0]], budgets: [0, 2675] }
  assert.deepEqual(totals(finance), after)
  console.log(JSON.stringify({ status: 'passed', phase: 'service-edit', sameRecord: true, invalidUpdatesRejected: 11, before, after }))

  finance.createTransaction({ ...oldValues, type: 'income', categoryId: incomeCategory.id, amount: 40, note: 'Fixture income' })
  const income = find(finance, 'Fixture income')
  finance.archiveCategory(incomeCategory.id)
  finance.archiveAccount(first.id)
  finance.updateTransaction(income.id, { ...oldValues, categoryId: incomeCategory.id, amount: 32.5, note: 'Fixture income corrected' })
  assert.equal(find(finance, 'Fixture income corrected').id, income.id)
  assert.equal(finance.getDashboard().income_cents, 3250)
  finance.restoreAccount(first.id)

  const recurringRule = recurring.save({ ...oldValues, type: 'expense', name: 'Fixture rule', dayOfMonth: 1, nextRunOn: oldValues.occurredAt })
  const { results: [run] } = recurring.runDue(oldValues.occurredAt)
  assert.equal(run.rule_id, recurringRule.id)
  const imported = imports.importTransactions({ source: 'csv', fileName: 'fixture.csv', accountId: first.id, defaultExpenseCategoryId: oldCategory.id,
    content: 'date,amount,type,note,id\n' + oldValues.occurredAt + ',-2,expense,Fixture import,fixture-01' })
  assert.equal(imported.batch.imported_count, 1)
  finance.createTransfer({ fromAccountId: first.id, toAccountId: second.id, amount: 1, occurredAt: oldValues.occurredAt })
  // A manually entered note matching an automation marker still belongs to the manual source.
  finance.createTransaction({ ...oldValues, type: 'expense', note: '周期自动记账' })
  const automated = finance.getLedgerEntries().filter((entry) => entry.origin === 'recurring' || entry.origin === 'import')
  assert.equal(automated.length, 2)
  const beforeRejected = finance.getLedgerEntries()
  for (const entry of automated) assert.throws(() => finance.updateTransaction(entry.id, newValues), /只能编辑手工/)
  assert.deepEqual(finance.getLedgerEntries(), beforeRejected)
  const manualMarker = beforeRejected.find((entry) => entry.note === '周期自动记账')
  assert.equal(manualMarker.origin, 'manual')
  finance.updateTransaction(manualMarker.id, { ...oldValues, note: 'Fixture manual marker corrected' })
  origins = finance.getLedgerEntries().map(({ id, source, origin }) => [id, source, origin])
  assert.deepEqual(origins.map(([, , origin]) => origin).sort(), ['import', 'manual', 'manual', 'manual', 'recurring', null].sort())
  verifyDatabaseIntegrity(database)
} finally {
  closeDatabase(database)
}

const reopened = open()
try {
  assert.deepEqual(find(reopened.finance, newValues.note), corrected)
  assert.deepEqual(reopened.finance.getLedgerEntries().map(({ id, source, origin }) => [id, source, origin]), origins)

  // Recreate the v5 shape after seeding through production services, then run the real upgrade.
  reopened.database.exec('ALTER TABLE transactions DROP COLUMN origin; DELETE FROM schema_migrations WHERE version = 6')
} finally {
  closeDatabase(reopened.database)
}

const upgraded = open()
try {
  assert.deepEqual(upgraded.finance.getLedgerEntries().map(({ id, source, origin }) => [id, source, origin]), origins)
  assert.deepEqual(find(upgraded.finance, newValues.note), corrected)
  verifyDatabaseIntegrity(upgraded.database)
  console.log(JSON.stringify({ status: 'passed', phase: 'service-reopen', incomeUpdated: true, archivedReferencesRetained: true,
    importAndRecurringRejected: true, originsPersisted: true, v5OriginBackfill: true, integrityCheck: 'ok' }))
} finally {
  closeDatabase(upgraded.database)
}
