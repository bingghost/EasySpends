import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { closeDatabase, openDatabase, verifyDatabaseIntegrity } from '../electron/database/connection'
import { AccountsRepository } from '../electron/database/repositories/accounts-repository'
import { AnalyticsRepository } from '../electron/database/repositories/analytics-repository'
import { BudgetsRepository } from '../electron/database/repositories/budgets-repository'
import { CategoriesRepository } from '../electron/database/repositories/categories-repository'
import { ImportsRepository } from '../electron/database/repositories/imports-repository'
import { LedgerRepository } from '../electron/database/repositories/ledger-repository'
import { TransactionsRepository } from '../electron/database/repositories/transactions-repository'
import { TransfersRepository } from '../electron/database/repositories/transfers-repository'
import { FinanceService } from '../electron/domain/finance-service'
import { ImportService } from '../electron/domain/import-service'
import { importFixtures } from './import-fixtures.mjs'

const profile = process.argv[2]
assert.ok(profile)
const key = randomBytes(32).toString('base64url')
function open() {
  const { database } = openDatabase(profile, 'easyspends.db', key, 'unavailable')
  const accounts = new AccountsRepository(database)
  const categories = new CategoriesRepository(database)
  const transactions = new TransactionsRepository(database)
  return {
    database,
    imports: new ImportService(database, accounts, categories, transactions, new ImportsRepository(database)),
    finance: new FinanceService(database, accounts, categories, transactions, new TransfersRepository(database),
      new LedgerRepository(database), new BudgetsRepository(database), new AnalyticsRepository(database))
  }
}

let { database, finance, imports } = open()
try {
  const [account] = finance.getAccounts()
  const [expense] = finance.getCategories('expense')
  const [income] = finance.getCategories('income')
  const { month } = finance.getDashboard()
  const [csv, wechat, alipay] = importFixtures(month).map((file) => ({
    ...file, accountId: account.id, defaultExpenseCategoryId: expense.id, defaultIncomeCategoryId: income.id
  }))
  const totals = () => [finance.getAccounts()[0].balance_cents, finance.getBudgets(month).total_spent_cents]
  const records = () => database.prepare('SELECT batch_id, source, external_key, transaction_id FROM imported_records ORDER BY id').all()
  const ledger = () => finance.getLedgerEntries()
  const history = (id) => imports.listHistory().find((batch) => batch.id === id)

  finance.saveBudget({ month, categoryId: expense.id, limit: 50 })
  finance.createTransaction({ type: 'expense', amount: 5, accountId: account.id, categoryId: expense.id, occurredAt: month + '-01', note: 'Manual fixture' })
  const manual = ledger()[0]
  assert.deepEqual(totals(), [-500, 500])
  for (const [input, counts, error] of [
    [csv, [1, 1, 1], /日期/],
    [wechat, [1, 0, 1], /无法判断/],
    [alipay, [2, 0, 0], null]
  ]) {
    const preview = imports.preview(input)
    assert.deepEqual([preview.valid_count, preview.duplicate_count, preview.invalid_count], counts)
    assert.equal(preview.rows[0].external_key, 'shared-key')
    assert.equal(preview.rows[0].category_name, expense.name)
    if (error) assert.match(preview.rows.find((row) => row.status === 'invalid').error_message, error)
  }
  assert.match(imports.preview({ ...csv, defaultExpenseCategoryId: income.id }).rows[0].error_message, /同类分类/)
  const edgeCases = imports.preview({
    ...csv,
    content: `update,date,amount,type,id
not-a-date,${month}-05,"12,34",expense,malformed-group
not-a-date,${month}-05,5,unknown,unknown-direction
not-a-date,${month}-05,"¥1,234.56",expense,valid-group
not-a-date,${month}-05,(1.25),,signed-fallback
not-a-date,${month}-05,90071992547409.82,income,safe-cents`
  })
  assert.deepEqual(edgeCases.rows.map(({ status, amount_cents, type }) => [status, amount_cents, type]), [
    ['invalid', 0, 'expense'],
    ['invalid', 500, 'expense'],
    ['ready', 123456, 'expense'],
    ['ready', 125, 'expense'],
    ['ready', 9007199254740982, 'income']
  ])
  const missingDirection = imports.preview({
    ...wechat,
    content: `交易时间,金额,交易单号\n${month}-05,10,missing-direction`
  })
  assert.match(missingDirection.rows[0].error_message, /无法判断收入或支出/)
  const unquotedAmount = imports.preview({
    ...csv,
    content: `date,amount,note\n${month}-05,1,234,unquoted-amount`
  })
  assert.match(unquotedAmount.rows[0].error_message, /列数超过表头/)
  assert.deepEqual(imports.listHistory(), [])
  assert.deepEqual(records(), [])
  assert.deepEqual(ledger(), [manual])

  const csvBatch = imports.importTransactions(csv).batch
  assert.equal(csvBatch.imported_count, 1)
  assert.equal(imports.importTransactions(csv).batch.imported_count, 0)
  const wechatBatch = imports.importTransactions(wechat).batch
  assert.equal(wechatBatch.imported_count, 1)
  assert.deepEqual(totals(), [-875, 875])
  const before = { records: records(), ledger: ledger(), totals: totals() }

  // Force SQLite to fail after the first Alipay row and its key were written.
  database.exec(`
    CREATE TEMP TRIGGER fail_second_import BEFORE INSERT ON imported_records
    WHEN NEW.source = 'alipay' AND NEW.external_key = 'income-key'
      AND EXISTS (SELECT 1 FROM imported_records WHERE source = 'alipay' AND external_key = 'shared-key')
    BEGIN SELECT RAISE(ABORT, 'fixture second-row failure'); END;
  `)
  assert.throws(() => imports.importTransactions(alipay), /fixture second-row failure/)
  database.exec('DROP TRIGGER fail_second_import')
  assert.deepEqual({ records: records(), ledger: ledger(), totals: totals() }, before)
  const failed = imports.listHistory()[0]
  assert.deepEqual([failed.status, failed.row_count, failed.imported_count, failed.live_count], ['failed', 2, 0, 0])
  assert.throws(() => imports.revokeBatch(failed.id, 0), /已完成/)

  // Also fail at the batch status write, after all rows were inserted.
  database.exec(`
    CREATE TEMP TRIGGER fail_import_completion BEFORE UPDATE OF status ON import_batches
    WHEN NEW.status = 'completed'
    BEGIN SELECT RAISE(ABORT, 'fixture completion failure'); END;
  `)
  assert.throws(() => imports.importTransactions(alipay), /fixture completion failure/)
  database.exec('DROP TRIGGER fail_import_completion')
  assert.deepEqual({ records: records(), ledger: ledger(), totals: totals() }, before)
  assert.equal(imports.listHistory()[0].status, 'failed')

  const alipayBatch = imports.importTransactions(alipay).batch
  assert.deepEqual([alipayBatch.status, alipayBatch.imported_count, alipayBatch.live_count], ['completed', 2, 2])
  assert.equal(imports.importTransactions(alipay).batch.imported_count, 0)
  assert.deepEqual(imports.listHistory(2, alipayBatch.id).map(({ id }) => id), [alipayBatch.id - 1, failed.id])
  const importedTotals = totals()
  assert.deepEqual(importedTotals, [-250, 1250])
  const alipayRecords = records().filter(({ batch_id }) => batch_id === alipayBatch.id)
  const alipayIds = alipayRecords.map(({ transaction_id }) => transaction_id)
  assert.throws(() => imports.revokeBatch(alipayBatch.id, 1), /重新确认/)
  assert.throws(() => imports.revokeBatch('1', 1), /无效/)

  // A damaged legacy link must never turn a manual entry into a revocation target.
  database.prepare('UPDATE imported_records SET transaction_id = ? WHERE transaction_id = ?').run(manual.id, alipayIds[0])
  assert.throws(() => imports.revokeBatch(alipayBatch.id, 2), /归属不一致/)
  assert.ok(ledger().some(({ id }) => id === manual.id))
  database.prepare('UPDATE imported_records SET transaction_id = ? WHERE batch_id = ? AND transaction_id = ?')
    .run(alipayIds[0], alipayBatch.id, manual.id)

  database.exec(`
    CREATE TEMP TRIGGER fail_revoke BEFORE UPDATE OF revoked_at ON import_batches
    BEGIN SELECT RAISE(ABORT, 'fixture revocation failure'); END;
  `)
  assert.throws(() => imports.revokeBatch(alipayBatch.id, 2), /fixture revocation failure/)
  database.exec('DROP TRIGGER fail_revoke')
  assert.deepEqual(records().filter(({ batch_id }) => batch_id === alipayBatch.id), alipayRecords)
  assert.deepEqual(totals(), importedTotals)
  assert.equal(history(alipayBatch.id).status, 'completed')

  // A synthetic v6 layout retains its batch links when reopening in v7.
  database.exec(`
    DROP INDEX idx_imported_records_batch;
    ALTER TABLE import_batches DROP COLUMN revoked_at;
    ALTER TABLE import_batches DROP COLUMN revoked_count;
    DELETE FROM schema_migrations WHERE version = 7;
  `)
  closeDatabase()
  ;({ database, finance, imports } = open())
  assert.deepEqual(history(alipayBatch.id), alipayBatch)
  assert.deepEqual(records().filter(({ batch_id }) => batch_id === alipayBatch.id), alipayRecords)

  const revoked = imports.revokeBatch(alipayBatch.id, 2)
  assert.deepEqual([revoked.status, revoked.live_count, revoked.revoked_count, revoked.imported_count], ['revoked', 0, 2, 2])
  assert.ok(revoked.revoked_at)
  assert.deepEqual({ records: records(), ledger: ledger(), totals: totals() }, before)
  assert.ok(ledger().every(({ id }) => !alipayIds.includes(id)))
  assert.equal(history(csvBatch.id).live_count, 1)
  assert.equal(history(wechatBatch.id).live_count, 1)
  assert.deepEqual(imports.revokeBatch(alipayBatch.id, 2), revoked)
  assert.equal(imports.preview(alipay).valid_count, 2)
  assert.equal(imports.importTransactions(alipay).batch.imported_count, 2)
  assert.deepEqual(imports.revokeBatch(alipayBatch.id, 2), revoked)
  assert.deepEqual(totals(), importedTotals)

  closeDatabase()
  ;({ database, finance, imports } = open())
  assert.deepEqual(history(alipayBatch.id), revoked)
  assert.deepEqual(totals(), importedTotals)
  assert.equal(ledger().length, 5)
  assert.deepEqual(database.pragma('foreign_key_check'), [])
  verifyDatabaseIntegrity(database)
  console.log(JSON.stringify({
    status: 'passed', phase: 'import-service', arch: process.arch, formats: ['csv', 'wechat', 'alipay'],
    previewNoWrite: true, duplicateNoWrite: true, atomicFailurePhases: ['second-row', 'completion', 'revocation'],
    retryAndReimport: true, idempotentRevocation: true, v6UpgradeAndReopen: true,
    balanceAndBudgetCents: [before.totals, importedTotals, before.totals, importedTotals], integrityCheck: 'ok'
  }))
} finally {
  closeDatabase()
}
