import type Database from 'better-sqlite3'
import { AccountsRepository } from '../database/repositories/accounts-repository'
import { CategoriesRepository } from '../database/repositories/categories-repository'
import { RecurringRepository } from '../database/repositories/recurring-repository'
import { TransactionsRepository } from '../database/repositories/transactions-repository'
import type { RecurringRunResult, RecurringRule, SaveRecurringRuleInput, TransactionType } from '../database/types'

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export function recurringLocalDate(date = new Date()) {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function isValidDate(value: string) {
  if (!DATE_PATTERN.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

function nextMonthDate(current: string, day: number) {
  const [year, month] = current.split('-').map(Number)
  const next = new Date(year, month, 1)
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate()
  const date = new Date(next.getFullYear(), next.getMonth(), Math.min(day, lastDay))
  return recurringLocalDate(date)
}

export class RecurringService {
  constructor(
    private readonly database: Database.Database,
    private readonly recurring: RecurringRepository,
    private readonly accounts: AccountsRepository,
    private readonly categories: CategoriesRepository,
    private readonly transactions: TransactionsRepository
  ) {}

  list(includeDisabled = true) {
    return this.recurring.list(includeDisabled)
  }

  save(input: unknown): RecurringRule {
    if (!input || typeof input !== 'object') throw new Error('周期记账参数无效')
    const value = input as Partial<SaveRecurringRuleInput>
    const name = typeof value.name === 'string' ? value.name.trim() : ''
    if (!name || name.length > 80) throw new Error('周期记账名称不能为空且不能超过 80 个字符')
    if (value.type !== 'income' && value.type !== 'expense') throw new Error('周期记账类型无效')
    if (!Number.isSafeInteger(value.accountId) || Number(value.accountId) <= 0) throw new Error('账户 ID 无效')
    if (!Number.isSafeInteger(value.categoryId) || Number(value.categoryId) <= 0) throw new Error('分类 ID 无效')
    const amount = Number(value.amount)
    const amountCents = Math.round(amount * 100)
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new Error('周期记账金额至少为 0.01')
    const dayOfMonth = Number(value.dayOfMonth)
    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) throw new Error('执行日必须是 1-31')
    if (typeof value.nextRunOn !== 'string' || !isValidDate(value.nextRunOn)) throw new Error('下次执行日期格式无效')
    const nextRunOn = value.nextRunOn
    if (value.id !== undefined && (!Number.isSafeInteger(value.id) || Number(value.id) <= 0)) throw new Error('周期规则 ID 无效')
    const accountId = value.accountId as number
    const categoryId = value.categoryId as number
    const account = this.accounts.findById(accountId, false)
    if (!account) throw new Error('账户不存在、已归档或已被删除')
    const category = this.categories.findById(categoryId, false)
    if (!category) throw new Error('分类不存在、已归档或已被删除')
    if (category.type !== value.type) throw new Error('周期记账类型与分类类型不匹配')
    const note = typeof value.note === 'string' ? value.note.trim() : ''
    if (note.length > 500) throw new Error('备注不能超过 500 个字符')
    return this.database.transaction(() => {
      if (value.id !== undefined) {
        const current = this.recurring.findById(value.id)
        if (!current) throw new Error('周期规则不存在或已被删除')
        if (current.last_processed_month && nextRunOn.slice(0, 7) <= current.last_processed_month) {
          throw new Error('下次执行日期必须晚于已处理月份')
        }
      }
      return this.recurring.save({
        name,
        type: value.type as TransactionType,
        amountCents,
        accountId,
        categoryId,
        dayOfMonth,
        nextRunOn,
        note,
        isEnabled: value.isEnabled === false ? 0 : 1
      }, value.id)
    }).immediate()
  }

  delete(id: unknown) {
    if (!Number.isSafeInteger(id) || Number(id) <= 0) throw new Error('周期规则 ID 无效')
    const result = this.recurring.remove(Number(id))
    if (result.changes === 0) throw new Error('周期规则不存在或已被删除')
  }

  runDue(asOfDate = recurringLocalDate(), includeFailed = false, ruleId?: number) {
    if (!isValidDate(asOfDate)) throw new Error('执行日期格式无效')
    const now = new Date().toISOString()
    const post = this.database.transaction((rule: RecurringRule) => {
      const results: RecurringRunResult[] = []
      let occurredAt = rule.next_run_on
      while (occurredAt <= asOfDate) {
        const nextRunOn = nextMonthDate(occurredAt, rule.day_of_month)
        if (!isValidDate(occurredAt) || !isValidDate(nextRunOn) || occurredAt.slice(0, 7) <= (rule.last_processed_month ?? '')) {
          throw new Error('周期规则日期无效')
        }
        const transaction = this.transactions.insert({
          type: rule.type,
          amountCents: rule.amount_cents,
          accountId: rule.account_id,
          categoryId: rule.category_id,
          occurredAt,
          note: rule.note ? `${rule.note} · 自动记账` : '周期自动记账'
        }, 'recurring')
        this.recurring.markRun(rule.id, occurredAt, nextRunOn, now)
        results.push({ rule_id: rule.id, transaction_id: Number(transaction.lastInsertRowid), occurred_at: occurredAt, next_run_on: nextRunOn })
        occurredAt = nextRunOn
      }
      return results
    })
    const runRule = this.database.transaction((id: number) => {
      // Re-read under the write lock. A concurrent check may already have advanced this rule.
      const rule = this.recurring.findById(id)
      if (!rule?.is_enabled || rule.next_run_on > asOfDate || (!includeFailed && rule.last_run_error)) return []
      const account = this.accounts.findById(rule.account_id, false)
      const category = this.categories.findById(rule.category_id, false)
      const problem = !account ? '账户不可用，请恢复账户或编辑规则。'
        : category?.type !== rule.type ? '分类不可用或类型不符，请恢复分类或编辑规则。' : ''
      if (problem) {
        this.recurring.markFailure(id, now, problem)
        return null
      }
      try {
        return post(rule)
      } catch (error) {
        console.error('周期流水写入失败', error)
        this.recurring.markFailure(id, now, '流水未写入，请重试。')
        return null
      }
    })
    const results: RecurringRunResult[] = []
    let failed = 0
    for (const { id } of this.recurring.findDue(asOfDate, includeFailed, ruleId)) {
      const posted = runRule.immediate(id)
      if (posted === null) failed += 1
      else for (const result of posted) results.push(result)
    }
    return { results, failed }
  }
}
