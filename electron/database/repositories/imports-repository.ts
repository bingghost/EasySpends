import type Database from 'better-sqlite3'
import type { ImportBatch, ImportSource } from '../types'

const batchSelect = `
  SELECT id, source, file_name, row_count, imported_count, skipped_count,
    CASE WHEN revoked_at IS NOT NULL THEN 'revoked' ELSE status END AS status,
    error_message, created_at, revoked_at, revoked_count,
    (SELECT COUNT(*) FROM imported_records WHERE batch_id = import_batches.id) AS live_count
  FROM import_batches
`

export class ImportsRepository {
  constructor(private readonly database: Database.Database) {}

  createBatch(source: ImportSource, fileName: string): ImportBatch {
    const result = this.database.prepare(`
      INSERT INTO import_batches (source, file_name, status)
      VALUES (?, ?, 'processing')
    `).run(source, fileName)
    return this.findBatch(Number(result.lastInsertRowid))!
  }

  findBatch(id: number): ImportBatch | undefined {
    return this.database.prepare(`
      ${batchSelect} WHERE id = ?
    `).get(id) as ImportBatch | undefined
  }

  hasExternalKey(source: ImportSource, externalKey: string) {
    return Boolean(this.database.prepare(`
      SELECT 1 FROM imported_records WHERE source = ? AND external_key = ? LIMIT 1
    `).get(source, externalKey))
  }

  addRecord(batchId: number, source: ImportSource, externalKey: string, transactionId: number, rawData: string) {
    this.database.prepare(`
      INSERT INTO imported_records (batch_id, source, external_key, transaction_id, raw_data)
      VALUES (?, ?, ?, ?, ?)
    `).run(batchId, source, externalKey, transactionId, rawData)
  }

  completeBatch(id: number, rowCount: number, importedCount: number, skippedCount: number) {
    this.database.prepare(`
      UPDATE import_batches
      SET row_count = ?, imported_count = ?, skipped_count = ?, status = 'completed', error_message = ''
      WHERE id = ?
    `).run(rowCount, importedCount, skippedCount, id)
    return this.findBatch(id)!
  }

  failBatch(id: number, errorMessage: string, rowCount = 0) {
    this.database.prepare(`
      UPDATE import_batches
      SET row_count = ?, status = 'failed', error_message = ?
      WHERE id = ?
    `).run(rowCount, errorMessage, id)
    return this.findBatch(id)!
  }

  revokeBatch(id: number, expectedCount: number): ImportBatch {
    // Deleting the batch's transactions also removes their deduplication keys via the foreign key.
    const { changes } = this.database.prepare(`
      DELETE FROM transactions
      WHERE origin = 'import'
        AND id IN (SELECT transaction_id FROM imported_records WHERE batch_id = ?)
        AND NOT EXISTS (
          SELECT 1 FROM imported_records WHERE transaction_id = transactions.id AND batch_id <> ?
        )
    `).run(id, id)
    if (changes !== expectedCount) throw new Error('批次包含归属不一致的流水，撤销已取消')
    this.database.prepare(`
      UPDATE import_batches SET revoked_at = CURRENT_TIMESTAMP, revoked_count = ? WHERE id = ?
    `).run(changes, id)
    return this.findBatch(id)!
  }

  list(limit = 20, beforeId?: number): ImportBatch[] {
    if (beforeId !== undefined) {
      return this.database.prepare(`
        ${batchSelect} WHERE id < ? ORDER BY id DESC LIMIT ?
      `).all(beforeId, limit) as ImportBatch[]
    }
    return this.database.prepare(`
      ${batchSelect} ORDER BY id DESC LIMIT ?
    `).all(limit) as ImportBatch[]
  }
}
