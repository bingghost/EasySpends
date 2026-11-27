import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { app } from 'electron'
import { closeDatabase, openDatabase, verifyDatabaseIntegrity } from '../electron/database/connection.ts'
import { getDatabaseKey } from '../electron/security/key-manager.ts'
import { BackupService } from '../electron/services/backup-service.ts'

const [root, phase] = process.argv.slice(2)
const profile = join(root, 'profile')
const legacyProfile = join(root, 'legacy')
const emptyProfile = join(root, 'empty')
const isElectron = Boolean(process.versions.electron)
const fileHeader = Buffer.from('SQLite format 3\0')
const backupPath = join(root, 'ledger.esb')
const expectedPath = join(root, 'expected.json')

function keyFor(directory) {
  return isElectron ? getDatabaseKey(directory) : { key: randomBytes(32).toString('base64url'), storage: 'unavailable' }
}

function open(directory, { key, storage }) {
  return openDatabase(directory, 'easyspends.db', key, storage)
}

function assertEncrypted(path) {
  const header = readFileSync(path).subarray(0, 16)
  assert.equal(header.length, 16)
  assert.notDeepEqual(header, fileHeader)
}

function withDatabase(path, key, check) {
  const database = new Database(path, { readonly: true, fileMustExist: true })
  try {
    if (key) database.key(Buffer.from(key, 'base64url'))
    verifyDatabaseIntegrity(database)
    return check(database)
  } finally {
    database.close()
  }
}

function legacySnapshot(database) {
  return {
    accounts: database.prepare('SELECT id, name, type, currency, opening_balance_cents, created_at FROM accounts ORDER BY id').all(),
    categories: database.prepare('SELECT id, name, type, color, created_at FROM categories ORDER BY id').all(),
    transactions: database.prepare('SELECT id, type, amount_cents, account_id, category_id, note, occurred_at, created_at FROM transactions ORDER BY id').all()
  }
}

function snapshot(database) {
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name NOT LIKE 'sqlite_%' OR name = 'sqlite_sequence') ORDER BY name").pluck().all()
  return Object.fromEntries(tables.map((name) => [
    name, database.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all()
  ]))
}

function migrationVersions(database) {
  return database.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all()
}

function protectionFile(directory, operation) {
  const files = readdirSync(directory).filter((name) => name.startsWith(`easyspends-pre-${operation}-`) && name.endsWith('.db'))
  assert.equal(files.length, 1)
  return join(directory, files[0])
}

function createLegacyFixture() {
  mkdirSync(legacyProfile)
  const path = join(root, 'legacy-fixture.db')
  // Representative v1 schema from before schema_migrations was introduced.
  const database = new Database(path)
  try {
    database.exec(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'cash',
        currency TEXT NOT NULL DEFAULT 'CNY', opening_balance_cents INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('income', 'expense')), color TEXT NOT NULL DEFAULT '#A8AFBB',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0), account_id INTEGER NOT NULL REFERENCES accounts(id),
        category_id INTEGER NOT NULL REFERENCES categories(id), note TEXT NOT NULL DEFAULT '',
        occurred_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_transactions_occurred_at ON transactions(occurred_at);
      CREATE INDEX idx_transactions_type ON transactions(type);
      INSERT INTO accounts (id, name, type, opening_balance_cents)
        VALUES (7, 'Fixture cash', 'cash', 12345), (19, 'Fixture bank', 'bank', -400);
      INSERT INTO categories (id, name, type) VALUES (5, 'Fixture income', 'income'), (9, 'Fixture expense', 'expense');
      INSERT INTO transactions (id, type, amount_cents, account_id, category_id, occurred_at)
        VALUES (11, 'income', 60015, 7, 5, '2026-01-01');
    `)
    assert.equal(database.pragma('journal_mode = WAL', { simple: true }), 'wal')
    database.exec(`INSERT INTO transactions (id, type, amount_cents, account_id, category_id, occurred_at)
      VALUES (23, 'expense', 2004, 19, 9, '2026-01-02')`)
    // Capture a legacy ledger with a committed transaction still in WAL.
    const target = join(legacyProfile, 'easyspends.db')
    copyFileSync(path, target)
    copyFileSync(path + '-wal', target + '-wal')
    return legacySnapshot(database)
  } finally {
    database.close()
  }
}

function checkEmptyLedgerRoundTrip() {
  const credentials = keyFor(emptyProfile)
  const { database, databasePath } = open(emptyProfile, credentials)
  const service = new BackupService(emptyProfile, databasePath, credentials.key, credentials.storage, database)
  const emptyBackupPath = join(root, 'empty.esb')
  let source
  try {
    // An unused ledger can have all its starter accounts and categories deleted.
    database.exec('DELETE FROM accounts; DELETE FROM categories;')
    source = snapshot(database)
    assert.equal(source.accounts.length, 0)
    assert.equal(source.categories.length, 0)
    service.createBackup(emptyBackupPath)
    database.exec("INSERT INTO accounts (name) VALUES ('After backup')")
    const beforeRestore = snapshot(database)
    service.restoreBackup(emptyBackupPath)
    assert.deepEqual(withDatabase(protectionFile(emptyProfile, 'restore'), credentials.key, snapshot), beforeRestore)
  } finally {
    closeDatabase(database)
  }
  const reopened = open(emptyProfile, credentials)
  try {
    verifyDatabaseIntegrity(reopened.database)
    assert.deepEqual(snapshot(reopened.database), source, '恢复不得重新生成已删除的初始账户和分类')
  } finally {
    closeDatabase(reopened.database)
  }
  return source
}

function runRoundTrip() {
  const expectedLegacy = createLegacyFixture()
  const legacyKey = keyFor(legacyProfile)
  const upgraded = open(legacyProfile, legacyKey)
  let upgradedSnapshot
  try {
    assertEncrypted(upgraded.databasePath)
    verifyDatabaseIntegrity(upgraded.database)
    assert.deepEqual(legacySnapshot(upgraded.database), expectedLegacy)
    assert.deepEqual(migrationVersions(upgraded.database), [1, 2, 3, 4, 5, 6, 7, 8])
    upgradedSnapshot = snapshot(upgraded.database)
    const safetyPath = protectionFile(legacyProfile, 'upgrade')
    assert.deepEqual(readFileSync(safetyPath).subarray(0, 16), fileHeader)
    assert.deepEqual(withDatabase(safetyPath, null, legacySnapshot), expectedLegacy)
  } finally {
    closeDatabase(upgraded.database)
  }
  const legacyReopened = open(legacyProfile, legacyKey)
  try {
    assert.deepEqual(snapshot(legacyReopened.database), upgradedSnapshot)
    protectionFile(legacyProfile, 'upgrade')
  } finally {
    closeDatabase(legacyReopened.database)
  }

  const incompatibleProfile = join(root, 'incompatible-legacy')
  mkdirSync(incompatibleProfile)
  const incompatiblePath = join(incompatibleProfile, 'easyspends.db')
  copyFileSync(protectionFile(legacyProfile, 'upgrade'), incompatiblePath)
  const incompatible = new Database(incompatiblePath)
  try {
    incompatible.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, 'fixture', 'unrecognized-checksum');
    `)
  } finally {
    incompatible.close()
  }
  assert.throws(() => open(incompatibleProfile, keyFor(incompatibleProfile)), /迁移校验失败/)
  assert.deepEqual(readFileSync(incompatiblePath).subarray(0, 16), fileHeader)
  assert.deepEqual(withDatabase(incompatiblePath, null, legacySnapshot), expectedLegacy)
  assert.deepEqual(withDatabase(protectionFile(incompatibleProfile, 'upgrade'), null, legacySnapshot), expectedLegacy)

  const credentials = keyFor(profile)
  if (isElectron) assert.equal(credentials.storage, 'macos-keychain')
  const { database, databasePath } = open(profile, credentials)
  const service = new BackupService(profile, databasePath, credentials.key, credentials.storage, database)
  try {
    assertEncrypted(databasePath)
    assert.deepEqual(migrationVersions(database), [1, 2, 3, 4, 5, 6, 7, 8])
    assert.equal(snapshot(database).accounts.length, 2)
    assert.equal(snapshot(database).categories.length, 12)
    const account = database.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').pluck().get()
    const expense = database.prepare("SELECT id FROM categories WHERE type = 'expense' ORDER BY id LIMIT 1").pluck().get()
    const insert = database.prepare(`INSERT INTO transactions (type, amount_cents, account_id, category_id, occurred_at)
      VALUES ('expense', ?, ?, ?, '2026-01-02')`)
    insert.run(4401, account, expense)
    const source = snapshot(database)
    const backup = service.createBackup(backupPath)
    assert.equal(backup.encrypted, true)
    assert.equal(backup.bytes, readFileSync(backupPath).length)
    assert.throws(() => service.createBackup(databasePath), /备份目标不能覆盖/)
    assert.throws(() => service.createBackup(join(profile, '.DATABASE-KEY')), /备份目标不能覆盖/)

    const originalBackup = readFileSync(backupPath)
    const reader = new Database(databasePath, { readonly: true, fileMustExist: true })
    try {
      reader.key(Buffer.from(credentials.key, 'base64url'))
      reader.exec('BEGIN')
      assert.deepEqual(snapshot(reader), source)
      insert.run(5502, account, expense)
      database.pragma('busy_timeout = 0')
      assert.throws(() => service.createBackup(backupPath), /未写回/)
      assert.deepEqual(readFileSync(backupPath), originalBackup)
      assert.throws(() => service.restoreBackup(backupPath), /未写回/)
      assert.equal(database.open, true)
    } finally {
      reader.close()
      database.pragma('busy_timeout = 5000')
    }

    const badPath = join(root, 'corrupt.esb')
    const corrupt = Buffer.from(originalBackup)
    corrupt[corrupt.length - 1] ^= 1
    writeFileSync(badPath, corrupt)
    const beforeFailures = snapshot(database)
    assert.throws(() => service.restoreBackup(badPath), /备份认证失败/)
    const wrongKey = keyFor(join(root, 'other-profile')).key
    const wrongKeyService = new BackupService(profile, databasePath, wrongKey, credentials.storage, database)
    assert.throws(() => wrongKeyService.restoreBackup(backupPath), /备份认证失败/)
    // A valid envelope around SQLite bytes encrypted with a different key must also fail.
    const mismatchedPath = join(root, 'mismatched.esb')
    wrongKeyService.createBackup(mismatchedPath)
    assert.throws(() => wrongKeyService.restoreBackup(mismatchedPath), /not a database/i)
    const futurePath = join(root, 'future-version.esb')
    const futureVersion = migrationVersions(database).at(-1) + 1
    database.prepare('INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)').run(futureVersion, 'future-fixture', 'future-fixture')
    service.createBackup(futurePath)
    database.prepare('DELETE FROM schema_migrations WHERE version = ?').run(futureVersion)
    assert.throws(() => service.restoreBackup(futurePath), /数据库版本高于当前应用/)
    assert.equal(database.open, true)
    assert.deepEqual(snapshot(database), beforeFailures)
    assert.equal(readdirSync(profile).some((name) => name.startsWith('easyspends-pre-restore-')), false)
    insert.run(6603, account, expense)
    const beforeRestore = snapshot(database)

    const restored = service.restoreBackup(backupPath)
    assert.equal(restored.encrypted, true)
    assert.equal(database.open, false)
    const safetyPath = protectionFile(profile, 'restore')
    assertEncrypted(safetyPath)
    assert.deepEqual(withDatabase(safetyPath, credentials.key, snapshot), beforeRestore)
    assert.equal(readdirSync(profile).some((name) => name.startsWith('.restore-')), false)
    const reopened = open(profile, credentials)
    try {
      verifyDatabaseIntegrity(reopened.database)
      assert.deepEqual(snapshot(reopened.database), source)
    } finally {
      closeDatabase(reopened.database)
    }
    const emptySnapshot = checkEmptyLedgerRoundTrip()
    if (isElectron) writeFileSync(expectedPath, JSON.stringify({ source, beforeRestore, upgradedSnapshot, emptySnapshot }))
    console.log(JSON.stringify({
      status: 'passed', phase: 'round-trip', arch: process.arch, electron: process.versions.electron,
      keyStorage: credentials.storage === 'unavailable' ? 'substitute-random-key' : credentials.storage,
      newDatabaseEncrypted: true, legacyDatabaseEncrypted: true, legacyRows: [2, 2, 2], legacyWalPreserved: true,
      upgradeProtectionReadable: true, upgradeIdempotent: true, failedMigrationPreservedSource: true, integrityCheck: 'ok',
      backupAuthenticated: true, corruptBackupRejected: true, wrongKeyRejected: true, mismatchedDatabaseKeyRejected: true,
      busyWalRejected: true, failedRestoreKeptReadWrite: true, restoreProtectionReadable: true,
      restoredRows: source.transactions.length, protectedRows: beforeRestore.transactions.length, emptySnapshotMatches: true
    }))
  } finally {
    closeDatabase(database)
  }
}

function checkRestart() {
  assert.ok(existsSync(expectedPath))
  const { source, beforeRestore, upgradedSnapshot, emptySnapshot } = JSON.parse(readFileSync(expectedPath, 'utf8'))
  const credentials = keyFor(profile)
  const { database } = open(profile, credentials)
  const legacyKey = keyFor(legacyProfile)
  const legacy = open(legacyProfile, legacyKey)
  try {
    verifyDatabaseIntegrity(database)
    verifyDatabaseIntegrity(legacy.database)
    assert.deepEqual(snapshot(database), source)
    assert.deepEqual(snapshot(legacy.database), upgradedSnapshot)
    assert.deepEqual(withDatabase(protectionFile(profile, 'restore'), credentials.key, snapshot), beforeRestore)
    protectionFile(legacyProfile, 'upgrade')
    const empty = open(emptyProfile, keyFor(emptyProfile))
    try {
      verifyDatabaseIntegrity(empty.database)
      assert.deepEqual(snapshot(empty.database), emptySnapshot)
    } finally {
      closeDatabase(empty.database)
    }
    console.log(JSON.stringify({
      status: 'passed', phase: 'process-restart', arch: process.arch, electron: process.versions.electron,
      keyStorage: credentials.storage, restoredSnapshotMatches: true, legacySnapshotMatches: true,
      restoreProtectionReadable: true, emptySnapshotMatches: true, integrityCheck: 'ok'
    }))
  } finally {
    closeDatabase(database)
    closeDatabase(legacy.database)
  }
}

async function main() {
  if (isElectron) {
    const electronProfile = join(root, 'electron')
    assert.equal(process.platform, 'darwin')
    assert.equal(app.runningUnderARM64Translation, false)
    assert.equal(app.commandLine.getSwitchValue('user-data-dir'), electronProfile)
    app.setName('EasySpends Security Regression')
    app.setPath('userData', electronProfile)
    app.setPath('sessionData', electronProfile)
    await app.whenReady()
  }
  if (phase === 'round-trip') runRoundTrip()
  else if (phase === 'process-restart' && isElectron) checkRestart()
  else throw new Error('Unknown security smoke phase')
  if (isElectron) app.quit()
}

main().catch((error) => {
  console.error('Security service smoke failed:', error)
  if (isElectron) app.exit(1)
  else process.exitCode = 1
})
