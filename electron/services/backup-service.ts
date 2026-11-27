import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import EncryptedDatabaseConstructor from 'better-sqlite3-multiple-ciphers'
import {
  assertNoDatabaseSidecars, checkpointForCopy, copyDatabaseForSafety, verifyDatabaseIntegrity, type EncryptedDatabase
} from '../database/connection'
import { runMigrations } from '../database/migrations'
import type { BackupResult, SecurityStatus } from '../database/types'

type KeyStorage = SecurityStatus['keyStorage']
const MAGIC = Buffer.from('EASYSPENDS-BACKUP-V1\0', 'utf8')
const NONCE_LENGTH = 12
const TAG_LENGTH = 16

function backupKey(databaseKey: string) {
  return createHash('sha256').update(`EasySpends backup v1\0${databaseKey}`).digest()
}

export class BackupService {
  constructor(
    private readonly userDataPath: string,
    private readonly databasePath: string,
    private readonly databaseKey: string,
    private readonly keyStorage: KeyStorage,
    private readonly database: EncryptedDatabase
  ) {}

  getSecurityStatus(): SecurityStatus {
    return {
      encrypted: true,
      keyStorage: this.keyStorage,
      databasePath: this.databasePath,
      backupFormat: 'encrypted-aes-256-gcm'
    }
  }

  createBackup(targetPath: string): BackupResult {
    if (!targetPath) throw new Error('备份目标路径不能为空')
    if (!this.database.open) throw new Error('数据库尚未打开，无法创建备份')
    const target = resolve(targetPath)
    const directory = realpathSync(dirname(target))
    const name = basename(target)
    const dbName = basename(this.databasePath).toLowerCase()
    const normalizedName = name.toLowerCase()
    const destination = statSync(directory)
    const userData = statSync(this.userDataPath)
    if (destination.dev === userData.dev && destination.ino === userData.ino &&
      ([dbName, `${dbName}-wal`, `${dbName}-shm`, `${dbName}-journal`, '.database-key'].includes(normalizedName) ||
        normalizedName.startsWith('easyspends-pre-'))) {
      throw new Error('备份目标不能覆盖数据库、密钥或保护副本')
    }
    checkpointForCopy(this.database)
    const databaseBytes = readFileSync(this.databasePath)
    const nonce = randomBytes(NONCE_LENGTH)
    const cipher = createCipheriv('aes-256-gcm', backupKey(this.databaseKey), nonce)
    const ciphertext = Buffer.concat([cipher.update(databaseBytes), cipher.final()])
    const payload = Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), ciphertext])
    const stage = mkdtempSync(join(directory, '.backup-'))
    try {
      const tempPath = join(stage, 'backup.esb')
      writeFileSync(tempPath, payload, { mode: 0o600, flush: true })
      renameSync(tempPath, join(directory, name))
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
    return { path: targetPath, bytes: payload.byteLength, createdAt: new Date().toISOString(), encrypted: true }
  }

  // Only a fully authenticated, usable candidate can close the live connection.
  // Once the connection closes, the caller must reopen it even if replacement fails.
  restoreBackup(backupPath: string): BackupResult {
    if (!backupPath || !existsSync(backupPath)) throw new Error('备份文件不存在')
    if (!this.database.open) throw new Error('数据库尚未打开，无法恢复备份')
    const payload = readFileSync(backupPath)
    const nonceStart = MAGIC.length
    const tagStart = nonceStart + NONCE_LENGTH
    const ciphertextStart = tagStart + TAG_LENGTH
    if (payload.length <= ciphertextStart || !payload.subarray(0, nonceStart).equals(MAGIC)) {
      throw new Error('不是有效的 EasySpends 加密备份文件')
    }
    let restoredBytes: Buffer
    try {
      const decipher = createDecipheriv('aes-256-gcm', backupKey(this.databaseKey), payload.subarray(nonceStart, tagStart))
      decipher.setAuthTag(payload.subarray(tagStart, ciphertextStart))
      restoredBytes = Buffer.concat([decipher.update(payload.subarray(ciphertextStart)), decipher.final()])
    } catch {
      throw new Error('备份认证失败：文件已损坏或密钥不匹配')
    }

    const stage = mkdtempSync(join(this.userDataPath, '.restore-'))
    try {
      const candidatePath = join(stage, 'candidate.db')
      writeFileSync(candidatePath, restoredBytes, { mode: 0o600, flush: true })
      const candidate = new EncryptedDatabaseConstructor(candidatePath) as unknown as EncryptedDatabase
      try {
        candidate.key(Buffer.from(this.databaseKey, 'base64url'))
        const schema = candidate.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()
        if (!schema) throw new Error('备份缺少 EasySpends 迁移记录')
        candidate.pragma('foreign_keys = ON')
        verifyDatabaseIntegrity(candidate)
        runMigrations(candidate)
        verifyDatabaseIntegrity(candidate)
        checkpointForCopy(candidate)
      } finally {
        candidate.close()
      }
      assertNoDatabaseSidecars(candidatePath)
      checkpointForCopy(this.database)
      this.database.close()
      assertNoDatabaseSidecars(this.databasePath)
      copyDatabaseForSafety(this.databasePath, 'restore')
      renameSync(candidatePath, this.databasePath)
      return { path: backupPath, bytes: payload.byteLength, createdAt: new Date().toISOString(), encrypted: true }
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }
}
