import EncryptedDatabaseConstructor from 'better-sqlite3-multiple-ciphers'
import type BetterSqlite3 from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runMigrations } from './migrations'

export interface DatabaseConnection {
  database: EncryptedDatabase
  databasePath: string
  encrypted: boolean
  keyStorage: 'macos-keychain' | 'electron-safe-storage' | 'unavailable'
}

export type EncryptedDatabase = BetterSqlite3.Database & { key(key: Buffer): void; rekey(key: Buffer): void }
type KeyStorage = DatabaseConnection['keyStorage']

function isPlainSQLiteFile(databasePath: string) {
  const fd = openSync(databasePath, 'r')
  try {
    const header = Buffer.alloc(16)
    return readSync(fd, header, 0, header.length, 0) === header.length
      && header.equals(Buffer.from('SQLite format 3\0'))
  } finally {
    closeSync(fd)
  }
}

export function verifyDatabaseIntegrity(database: EncryptedDatabase) {
  if (database.pragma('integrity_check', { simple: true }) !== 'ok' || (database.pragma('foreign_key_check') as unknown[]).length > 0) {
    throw new Error('数据库完整性检查失败')
  }
}

export function checkpointForCopy(database: EncryptedDatabase) {
  const [result] = database.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
  if (result?.busy !== 0) throw new Error('数据库仍有未写回的日志，请关闭其他连接后重试')
}

export function assertNoDatabaseSidecars(databasePath: string) {
  if (['-wal', '-shm', '-journal'].some((suffix) => existsSync(databasePath + suffix))) {
    throw new Error('数据库仍有日志文件，无法安全替换')
  }
}

export function copyDatabaseForSafety(databasePath: string, operation: 'upgrade' | 'restore') {
  const safetyPath = join(dirname(databasePath), `easyspends-pre-${operation}-${randomUUID()}.db`)
  copyFileSync(databasePath, safetyPath, constants.COPYFILE_EXCL)
  try {
    chmodSync(safetyPath, 0o600)
    const fd = openSync(safetyPath, 'r+')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    return safetyPath
  } catch (error) {
    rmSync(safetyPath, { force: true })
    throw error
  }
}

function openEncryptedFile(databasePath: string, key: Buffer, encryptPlaintext = false) {
  const database = new EncryptedDatabaseConstructor(databasePath) as unknown as EncryptedDatabase
  try {
    if (encryptPlaintext) database.rekey(key)
    else database.key(key)
    // Keying is lazy. Read a page before callers run migrations or change journal mode.
    database.prepare('SELECT name FROM sqlite_master LIMIT 1').get()
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

function upgradePlainDatabase(databasePath: string, key: Buffer) {
  const legacy = new EncryptedDatabaseConstructor(databasePath) as unknown as EncryptedDatabase
  try {
    checkpointForCopy(legacy)
    verifyDatabaseIntegrity(legacy)
  } finally {
    legacy.close()
  }
  assertNoDatabaseSidecars(databasePath)
  const stage = mkdtempSync(join(dirname(databasePath), '.upgrade-'))
  try {
    const candidatePath = join(stage, 'candidate.db')
    const safetyPath = copyDatabaseForSafety(databasePath, 'upgrade')
    copyFileSync(safetyPath, candidatePath)
    // SQLite3MultipleCiphers requires rollback journal mode when rekeying.
    const plaintext = new EncryptedDatabaseConstructor(candidatePath)
    try {
      if (plaintext.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('无法切换旧数据库的日志模式')
      }
    } finally {
      plaintext.close()
    }
    const candidate = openEncryptedFile(candidatePath, key, true)
    try {
      candidate.pragma('foreign_keys = ON')
      runMigrations(candidate)
      verifyDatabaseIntegrity(candidate)
    } finally {
      candidate.close()
    }
    const reopened = openEncryptedFile(candidatePath, key)
    reopened.close()
    assertNoDatabaseSidecars(candidatePath)
    renameSync(candidatePath, databasePath)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

export function openDatabase(userDataPath: string, filename = 'easyspends.db', key?: string, keyStorage: KeyStorage = 'unavailable'): DatabaseConnection {
  mkdirSync(userDataPath, { recursive: true })
  const databasePath = join(userDataPath, filename)
  let database: EncryptedDatabase | undefined

  try {
    if (!key) throw new Error('数据库密钥未提供')
    const keyBuffer = Buffer.from(key, 'base64url')
    if (keyBuffer.byteLength !== 32) throw new Error('数据库密钥长度无效')
    if (existsSync(databasePath) && isPlainSQLiteFile(databasePath)) upgradePlainDatabase(databasePath, keyBuffer)
    database = openEncryptedFile(databasePath, keyBuffer)
    database.pragma('journal_mode = WAL')
    database.pragma('synchronous = NORMAL')
    database.pragma('foreign_keys = ON')
    database.pragma('busy_timeout = 5000')
    runMigrations(database)
    return { database, databasePath, encrypted: true, keyStorage }
  } catch (error) {
    database?.close()
    const message = error instanceof Error ? error.message : '数据库打开失败'
    throw new Error(`无法打开本地加密数据库：${message}`)
  }
}

export function closeDatabase(database?: EncryptedDatabase) {
  if (database?.open) database.close()
}
