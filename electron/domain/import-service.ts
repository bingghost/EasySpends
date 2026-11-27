import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AccountsRepository } from '../database/repositories/accounts-repository'
import { CategoriesRepository } from '../database/repositories/categories-repository'
import { ImportsRepository } from '../database/repositories/imports-repository'
import { TransactionsRepository } from '../database/repositories/transactions-repository'
import type { ImportPreview, ImportPreviewRow, ImportResult, ImportTransactionsInput, TransactionType } from '../database/types'

const DATE_PATTERN = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s+.*)?$/
const DATE_COLUMNS = ['日期', '交易时间', '交易日期', '发生时间', 'date', 'time']
const AMOUNT_COLUMNS = ['金额', '收支金额', '交易金额', 'amount', 'money']

function normalize(value: string) {
  return value.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s_\-（）()]/g, '')
}

function parseCsv(content: string) {
  const rows: string[][] = []
  let row: string[] = []
  let value = ''
  let quoted = false
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index]
    const next = content[index + 1]
    if (char === '"' && quoted && next === '"') { value += '"'; index += 1; continue }
    if (char === '"') { quoted = !quoted; continue }
    if (!quoted && (char === ',' || char === '\t')) { row.push(value); value = ''; continue }
    if (!quoted && (char === '\n' || char === '\r')) {
      if (char === '\r' && next === '\n') index += 1
      row.push(value); value = ''
      if (row.some((cell) => cell.trim() !== '')) rows.push(row)
      row = []
      continue
    }
    value += char
  }
  if (quoted) throw new Error('账单存在未闭合的引号')
  if (value || row.length > 0) { row.push(value); if (row.some((cell) => cell.trim() !== '')) rows.push(row) }
  return rows
}

function findColumn(headers: string[], candidates: string[]) {
  const normalizedHeaders = headers.map(normalize)
  const names = candidates.map(normalize)
  for (const name of names) {
    const index = normalizedHeaders.indexOf(name)
    if (index >= 0) return index
  }
  return names.map((name) => normalizedHeaders.findIndex((header) => header.includes(name))).find((index) => index >= 0) ?? -1
}

function parseDate(value: string) {
  const input = value.trim().replace(/T/, ' ')
  const match = input.match(DATE_PATTERN)
  if (!match) return null
  const month = String(Number(match[2])).padStart(2, '0')
  const day = String(Number(match[3])).padStart(2, '0')
  const result = `${match[1]}-${month}-${day}`
  const date = new Date(`${result}T00:00:00Z`)
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== result ? null : result
}

function parseAmount(value: string) {
  const text = value.trim()
  const parenthesized = text.startsWith('(') && text.endsWith(')')
  const number = (parenthesized ? text.slice(1, -1).trim() : text).replace(/^([+-]?)\s*[¥￥]\s*/, '$1')
  const match = /^([+-]?)(\d+|\d{1,3}(?:,\d{3})+)?(?:\.(\d{0,2}))?$/.exec(number)
  if (!match || (parenthesized && match[1])) return null
  const cents = Number((match[2] ?? '').replaceAll(',', '')) * 100 + Number((match[3] ?? '').padEnd(2, '0'))
  if (!Number.isSafeInteger(cents) || cents === 0) return null
  return parenthesized || match[1] === '-' ? -cents : cents
}

function inferType(typeValue: string, signedCents: number | null, allowAmountFallback: boolean): TransactionType | null {
  const type = typeValue.toLowerCase()
  if (/^(收入|收款|入账|转入|退款|income|credit|refund)$/.test(type)) return 'income'
  if (/^(支出|付款|消费|转出|expense|debit|payment)$/.test(type)) return 'expense'
  if (type || !allowAmountFallback || signedCents === null) return null
  return signedCents > 0 ? 'income' : 'expense'
}

function digest(row: string[]) {
  return createHash('sha1').update(row.join('\u001f')).digest('hex')
}

function findValue(row: string[], index: number) {
  return index >= 0 ? String(row[index] ?? '').trim() : ''
}

export class ImportService {
  constructor(
    private readonly database: Database.Database,
    private readonly accounts: AccountsRepository,
    private readonly categories: CategoriesRepository,
    private readonly transactions: TransactionsRepository,
    private readonly imports: ImportsRepository
  ) {}

  preview(input: ImportTransactionsInput): ImportPreview {
    return this.prepareImport(input).preview
  }

  private prepareImport(input: ImportTransactionsInput) {
    if (!input || typeof input.content !== 'string' || input.content.trim().length === 0) throw new Error('账单文件内容为空')
    if (!['csv', 'wechat', 'alipay', 'other'].includes(input.source)) throw new Error('账单来源无效')
    if (typeof input.fileName !== 'string' || !input.fileName.trim()) throw new Error('账单文件名无效')
    const account = Number.isSafeInteger(input.accountId) && this.accounts.findById(input.accountId, false)
    if (!account) throw new Error('导入账户不存在、已归档或已被删除')
    const platform = input.source === 'wechat' || input.source === 'alipay'
    const rows = parseCsv(input.content)
    const headerIndex = platform ? rows.findIndex((row) => findColumn(row, DATE_COLUMNS) >= 0 && findColumn(row, AMOUNT_COLUMNS) >= 0) : 0
    const headers = rows[headerIndex] ?? []
    const dateIndex = findColumn(headers, DATE_COLUMNS)
    const amountIndex = findColumn(headers, AMOUNT_COLUMNS)
    const typeIndex = findColumn(headers, ['收/支', '收支类型', '收支', '交易类型', 'type', 'direction'])
    const noteIndex = findColumn(headers, ['商品说明', '商品', '交易对方', '备注', '说明', 'description', 'note', 'name'])
    const keyIndex = findColumn(headers, ['交易订单号', '交易单号', '交易号', '流水号', '订单号', '外部id', 'id'])
    const categoryIndex = findColumn(headers, ['分类', '类别', 'category'])
    if (dateIndex < 0 || amountIndex < 0) throw new Error('无法识别账单日期或金额列，请使用 CSV 表头：日期、金额、收支类型、备注')

    const rawRows = rows.slice(headerIndex + 1)
    if (platform) {
      const footer = rawRows.findIndex((row) => row.slice(1).every((cell) => !cell.trim()) && /^\s*(?:[-=]{4,}|合计|共\s*\d+\s*笔)/.test(row[0]))
      if (footer >= 0) rawRows.splice(footer)
    }
    if (!rawRows.length) throw new Error('账单至少需要包含表头和一条数据')
    const seen = new Set<string>()
    const categoryIds: Array<number | undefined> = []
    const previewRows: ImportPreviewRow[] = rawRows.map((row, rowIndex) => {
      const rawDate = findValue(row, dateIndex)
      const rawAmount = findValue(row, amountIndex)
      const rawType = findValue(row, typeIndex)
      const signedCents = parseAmount(rawAmount)
      const amountCents = signedCents === null ? null : Math.abs(signedCents)
      const type = inferType(rawType, signedCents, !platform)
      const occurredAt = parseDate(rawDate)
      const externalKey = findValue(row, keyIndex) || digest(row)
      const categoryName = findValue(row, categoryIndex)
      let errorMessage: string | null = null
      if (row.slice(headers.length).some((cell) => cell.trim())) errorMessage = '账单列数超过表头，请检查金额等含逗号的字段是否使用引号'
      else if (!occurredAt) errorMessage = '日期格式无法识别'
      else if (!amountCents) errorMessage = '金额必须是非零数字，最多两位小数'
      else if (!type) errorMessage = '无法判断收入或支出类型'
      const namedCategory = type && categoryName ? this.categories.findByName(categoryName, type) : undefined
      const fallbackCategoryId = type === 'income' ? input.defaultIncomeCategoryId : input.defaultExpenseCategoryId
      const fallback = Number.isSafeInteger(fallbackCategoryId) ? this.categories.findById(fallbackCategoryId!, false) : undefined
      const category = namedCategory?.is_archived === 0 ? namedCategory : fallback?.type === type ? fallback : undefined
      if (!errorMessage && !category) errorMessage = '未找到可用的同类分类，请指定默认分类或在 CSV 中提供已有分类'
      categoryIds.push(category?.id)
      const duplicate = !errorMessage && (seen.has(externalKey) || this.imports.hasExternalKey(input.source, externalKey))
      if (!errorMessage && !duplicate) seen.add(externalKey)
      return {
        row_number: headerIndex + rowIndex + 2,
        external_key: externalKey,
        type: type ?? 'expense',
        amount_cents: amountCents ?? 0,
        occurred_at: occurredAt ?? '',
        note: findValue(row, noteIndex),
        category_name: category?.name ?? categoryName,
        account_name: account.name,
        status: errorMessage ? 'invalid' : duplicate ? 'duplicate' : 'ready',
        error_message: errorMessage
      }
    })
    const preview: ImportPreview = {
      source: input.source,
      file_name: input.fileName,
      rows: previewRows,
      valid_count: previewRows.filter((row) => row.status === 'ready').length,
      duplicate_count: previewRows.filter((row) => row.status === 'duplicate').length,
      invalid_count: previewRows.filter((row) => row.status === 'invalid').length
    }
    return { preview, rawRows, categoryIds }
  }

  listHistory(limit?: number, beforeId?: number) {
    const normalizedLimit = Math.min(Math.max(Math.trunc(Number(limit)) || 20, 1), 100)
    if (beforeId !== undefined && (!Number.isSafeInteger(beforeId) || beforeId < 1)) throw new Error('导入历史游标无效')
    return this.imports.list(normalizedLimit, beforeId)
  }

  importTransactions(input: ImportTransactionsInput): ImportResult {
    const { preview, rawRows, categoryIds } = this.prepareImport(input)
    const batch = this.imports.createBatch(input.source, input.fileName)
    try {
      return this.database.transaction(() => {
        let importedCount = 0
        let newDuplicates = 0
        for (const [index, row] of preview.rows.entries()) {
          if (row.status !== 'ready') continue
          if (this.imports.hasExternalKey(input.source, row.external_key)) {
            row.status = 'duplicate'
            newDuplicates += 1
            continue
          }
          const result = this.transactions.insert({
            type: row.type,
            amountCents: row.amount_cents,
            accountId: input.accountId,
            categoryId: categoryIds[index]!,
            occurredAt: row.occurred_at,
            note: row.note || `${input.source === 'wechat' ? '微信' : input.source === 'alipay' ? '支付宝' : 'CSV'}账单导入`
          }, 'import')
          this.imports.addRecord(batch.id, input.source, row.external_key, Number(result.lastInsertRowid), JSON.stringify(rawRows[index]))
          importedCount += 1
        }
        const completed = this.imports.completeBatch(batch.id, preview.rows.length, importedCount, preview.rows.length - importedCount)
        return { batch: completed, preview: { ...preview, valid_count: importedCount, duplicate_count: preview.duplicate_count + newDuplicates } }
      })()
    } catch (error) {
      this.imports.failBatch(batch.id, error instanceof Error ? error.message : '导入失败', preview.rows.length)
      throw error
    }
  }

  revokeBatch(id: number, expectedCount: number) {
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(expectedCount) || expectedCount < 0) {
      throw new Error('导入批次或撤销范围无效')
    }
    return this.database.transaction(() => {
      const batch = this.imports.findBatch(id)
      if (!batch) throw new Error('导入批次不存在')
      if (batch.status === 'revoked') return batch
      if (batch.status !== 'completed') throw new Error('只能撤销已完成的导入批次')
      if (batch.live_count !== expectedCount) throw new Error('批次流水已变化，请刷新后重新确认')
      return this.imports.revokeBatch(id, expectedCount)
    }).immediate()
  }
}
