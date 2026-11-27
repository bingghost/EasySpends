const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')
const { rendererActions } = require('./electron-core-acceptance.cjs')
const { version, build } = require('../package.json')

const root = resolve(__dirname, '..')
const dist = join(root, 'dist')
const report = join(root, 'docs/first-release-acceptance.md')
const marker = '### g08 宿主检查'
const evidence = []
const plaintextHeader = Buffer.from('SQLite format 3\0')
const startupTimeout = Number(process.env.EASYSPENDS_PACKAGE_STARTUP_TIMEOUT_MS ?? 45_000)

function record(message) {
  evidence.push(message)
  console.log(message)
}

function command(argv, { probe = false, input } = {}) {
  const result = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', input, timeout: 120_000 })
  const output = [result.stdout, result.stderr].map((value) => value?.trim()).filter(Boolean).join('\n')
  record('- `' + argv.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ') + '` 退出 `' +
    (result.status ?? result.signal ?? result.error?.code ?? 'unknown') + '`' +
    (output ? '\n\n  ~~~text\n  ' + output.split('\n').map((line) => line.trimEnd()).join('\n  ') + '\n  ~~~' : ''))
  if (!probe) assert.equal(result.status, 0, argv[0] + ' 执行失败')
  return { code: result.status, output }
}

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const block of fs.createReadStream(path)) hash.update(block)
  return hash.digest('hex')
}

function signature(path, isApp) {
  const details = command(['/usr/bin/codesign', '-dv', '--verbose=4', path], { probe: true })
  if (details.code !== 0) {
    assert.ok(!isApp && /not signed at all/i.test(details.output), '无法读取代码签名：' + path)
  } else {
    command(['/usr/bin/codesign', '--verify', ...(isApp ? ['--deep', '--strict'] : []), path])
  }
  const stapler = command(['/usr/bin/xcrun', 'stapler', 'validate', path], { probe: true })
  const gatekeeper = command(['/usr/sbin/spctl', '--assess', '--type', isApp ? 'execute' : 'open',
    ...(!isApp ? ['--context', 'context:primary-signature'] : []), '--verbose=4', path], { probe: true })
  const kind = details.code !== 0 ? '未签名'
    : /Signature=adhoc/.test(details.output) ? 'ad hoc'
      : details.output.match(/^Authority=(.+)$/m)?.[1] ?? '已签名，证书见命令输出'
  const notarization = stapler.code === 0 ? '已验证附加票据'
    : /source=Notarized Developer ID/i.test(gatekeeper.output) ? 'Gatekeeper 识别到公证'
      : '未验证到公证票据'
  record('- `' + path + '` 签名为 ' + kind + '，' + notarization + '。Gatekeeper 和 stapler 的原始结果见上。')
}

async function inspectApp(appPath, arch) {
  const plist = join(appPath, 'Contents/Info.plist')
  const plistValue = (key) => command(['/usr/libexec/PlistBuddy', '-c', 'Print :' + key, plist]).output
  assert.equal(plistValue('CFBundleIdentifier'), build.appId)
  assert.equal(plistValue('CFBundleShortVersionString'), version)
  const executable = plistValue('CFBundleExecutable')
  assert.equal(executable, build.productName)
  const binary = join(appPath, 'Contents/MacOS', executable)
  assert.equal(command(['/usr/bin/lipo', '-archs', binary]).output, arch)
  const archive = join(appPath, 'Contents/Resources/app.asar')
  const native = join(archive + '.unpacked', 'node_modules/better-sqlite3-multiple-ciphers', 'prebuilds', `darwin-${arch}.node`)
  assert.equal(command(['/usr/bin/lipo', '-archs', native]).output, arch)
  signature(appPath, true)

  const fromBuilder = createRequire(require.resolve('electron-builder/package.json'))
  const fromPackager = createRequire(fromBuilder.resolve('app-builder-lib/package.json'))
  const { extractFile } = fromPackager('@electron/asar')
  assert.equal(JSON.parse(extractFile(archive, 'package.json')).version, version)
  const files = fs.readdirSync(join(root, 'out'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  assert.ok(files.length > 0, '缺少本次生产构建')
  for (const file of files) {
    const absolute = join(file.parentPath, file.name)
    const path = absolute.slice(root.length + 1)
    assert.ok(extractFile(archive, path).equals(fs.readFileSync(absolute)), '包内构建不匹配：' + path)
  }
  record('- `' + appPath + '` 的 ' + files.length + ' 个生产构建文件与本次 `out/` 逐字节一致。')
  return { binary, archive, archiveHash: await sha256(archive), nativeHash: await sha256(native) }
}

async function waitFor(read, label, timeout = 10_000) {
  const end = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await delay(100)
  } while (Date.now() < end)
  throw new Error('等待超时：' + label)
}

// Chromium uses NUL-delimited JSON on the child's dedicated descriptors 3 and 4.
function connectPipe(input, output) {
  let id = 0
  let buffer = ''
  const pending = new Map()
  const fail = (error) => {
    for (const finish of pending.values()) finish(error)
  }
  input.on('error', fail)
  output.on('error', fail)
  output.on('close', () => fail(new Error('Electron 调试管道已关闭')))
  output.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk
    let separator
    while ((separator = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, separator))
      buffer = buffer.slice(separator + 1)
      pending.get(message.id)?.(message.error && new Error(message.error.message), message.result)
    }
  })
  return (method, params = {}, sessionId, timeoutMs = 45_000) => new Promise((accept, reject) => {
    const requestId = ++id
    const timeout = setTimeout(() => finish(new Error('Electron 未响应 ' + method)), timeoutMs)
    function finish(error, value) {
      clearTimeout(timeout)
      pending.delete(requestId)
      if (error) reject(error)
      else accept(value)
    }
    pending.set(requestId, finish)
    input.write(JSON.stringify({ id: requestId, method, params, sessionId }) + '\0')
  })
}

function rendererSnapshot(account) {
  const api = window.easySpends
  return Promise.all([api.getDashboard(), api.getCategories(), api.getLedgerEntries(), api.getSecurityStatus()])
    .then(([dashboard, categories, ledger, security]) => ({
      accountCount: dashboard.accounts.length,
      categoryCount: categories.length,
      balance: dashboard.accounts.find((entry) => entry.name === account)?.balance_cents ?? null,
      ledger: ledger.map(({ id, entry_type, amount_cents, origin, account_name, note }) =>
        ({ id, type: entry_type, cents: amount_cents, origin, account: account_name, note }))
        .sort((a, b) => a.id - b.id),
      security
    }))
}

async function runApp(app, profile, phase, check) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.NODE_OPTIONS
  const args = ['--user-data-dir=' + profile, '--remote-debugging-pipe']
  record('- ' + phase + ' 启动 `' + [app.binary, ...args].map((arg) => JSON.stringify(arg)).join(' ') + '`。')
  const child = spawn(app.binary, args, { cwd: profile, env, stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] })
  let exit
  const finished = new Promise((done) => {
    child.once('error', (error) => { exit = { error: error.message }; done() })
    child.once('close', (code, signal) => { exit = { code, signal }; done() })
  })
  const send = connectPipe(child.stdio[3], child.stdio[4])
  try {
    const url = pathToFileURL(join(app.archive, 'out/renderer/index.html')).href
    const target = await waitFor(async () => {
      assert.equal(exit, undefined, phase + ' 提前退出')
      const { targetInfos } = await send('Target.getTargets', {}, undefined, startupTimeout)
      return targetInfos.find((entry) => entry.type === 'page' && entry.url === url)
    }, phase + ' 的包内 renderer', startupTimeout)
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
    const evaluate = async (fn, ...args) => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
        returnByValue: true, awaitPromise: true, userGesture: true
      }, sessionId)
      if (exceptionDetails) throw new Error(result.description ?? exceptionDetails.text)
      return result.value
    }
    await waitFor(() => evaluate(() => !!window.easySpends && !!document.querySelector('.sidebar')), phase + ' 的 preload 与界面')
    const snapshot = async (account) => {
      const state = await evaluate(rendererSnapshot, account)
      assert.equal(fs.realpathSync(state.security.databasePath), join(profile, 'easyspends.db'))
      assert.equal(state.security.encrypted, true)
      assert.equal(state.security.keyStorage, 'macos-keychain')
      const header = fs.readFileSync(state.security.databasePath).subarray(0, 16)
      assert.equal(header.length, 16)
      assert.notDeepEqual(header, plaintextHeader)
      return state
    }
    const action = (name, ...args) => evaluate(rendererActions, name, ...args)
    const result = await check({ snapshot, action })
    assert.equal(exit, undefined, phase + ' 未等待正常退出')
    // Electron 43 handles EOF on the inherited pipe by calling Browser::Quit.
    child.stdio[3].end()
    await waitFor(() => exit, phase + ' 正常退出')
    assert.deepEqual(exit, { code: 0, signal: null })
    return result
  } finally {
    if (!exit) {
      child.kill('SIGKILL')
      await finished
    }
    record('- ' + phase + ' 进程退出结果 `' + JSON.stringify(exit) + '`。')
  }
}

async function writeFirstEntries({ snapshot, action }) {
  const account = '打包验收现金'
  const modal = '.modal-card'
  const interact = (name, ...args) => waitFor(() => action(name, ...args), args[0] ?? name)
  const submitted = () => waitFor(async () => {
    const error = await action('text', modal + ' .form-error')
    if (error) throw new Error(error)
    return !(await action('text', modal))
  }, '保存后关闭表单')

  const first = await snapshot(account)
  assert.deepEqual([first.accountCount, first.categoryCount, first.ledger], [2, 12, []])
  await interact('nav', '账户管理')
  await interact('click', '新建账户', '.accounts-page')
  await interact('fill', '账户名称', account, '.account-modal')
  await interact('fill', '期初余额', '100.00', '.account-modal')
  await interact('click', '创建账户', '.account-modal')
  await submitted()
  await interact('nav', '收支明细')
  await waitFor(() => action('findText', '.empty-state', '还没有收支记录'), '首开流水为空')
  for (const [type, amount, category] of [['支出', '18.25', '餐饮'], ['收入', '20.00', '工资']]) {
    await interact('click', '记一笔', '.topbar')
    await interact('click', type, modal)
    await interact('fill', '金额', amount, modal)
    await interact('fill', '分类', category, modal, true)
    await interact('fill', '账户', account, modal, true)
    await interact('fill', '备注', '打包合成' + type, modal)
    await interact('click', '保存记录', modal)
    await submitted()
  }
  await waitFor(async () => (await action('ledgerCount')) === 2, '收支明细展示两条流水')
  await interact('nav', '账户管理')
  await waitFor(async () => (await action('accountBalances', [account]))[0] === 10175, '账户界面余额 10175 分')
  const { ledger, balance } = await snapshot(account)
  assert.equal(balance, 10175)
  assert.deepEqual(ledger.map(({ type, cents, origin, account: name, note }) => [type, cents, origin, name, note]), [
    ['expense', 1825, 'manual', account, '打包合成支出'], ['income', 2000, 'manual', account, '打包合成收入']
  ])
  record('- DMG 首开有 2 个初始账户、12 个分类，流水为空。按指南建立 10000 分期初余额并通过表单写入支出 1825 分、收入 2000 分，界面和 IPC 均读到余额 10175 分。')
  return { account, ledger, balance }
}

function createLegacy(profile) {
  const path = join(profile, 'easyspends.db')
  command(['/usr/bin/sqlite3', '-bail', path], { input: `
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL,
      currency TEXT NOT NULL, opening_balance_cents INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL,
      color TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE transactions (id INTEGER PRIMARY KEY, type TEXT NOT NULL, amount_cents INTEGER NOT NULL,
      account_id INTEGER NOT NULL REFERENCES accounts(id), category_id INTEGER NOT NULL REFERENCES categories(id),
      note TEXT NOT NULL DEFAULT '', occurred_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO accounts VALUES (7, 'Legacy synthetic', 'cash', 'CNY', 10000, CURRENT_TIMESTAMP);
    INSERT INTO categories VALUES (8, 'Legacy expense', 'expense', '#A8AFBB', CURRENT_TIMESTAMP);
    INSERT INTO transactions VALUES (9, 'expense', 1825, 7, 8, 'synthetic v1', date('now','localtime'), CURRENT_TIMESTAMP);
  ` })
  assert.deepEqual(fs.readFileSync(path).subarray(0, 16), plaintextHeader)
  record('- 用系统 SQLite 创建 v1 三表明文合成账本，含 10000 分期初余额和一笔 1825 分支出。')
  return path
}

async function verify(work) {
  const arch = command(['/usr/bin/uname', '-m']).output
  const appleSilicon = command(['/usr/sbin/sysctl', '-in', 'hw.optional.arm64'], { probe: true }).output === '1'
  assert.equal(arch, appleSilicon ? 'arm64' : 'x86_64', '请在当前 Mac 原生架构运行检查')
  assert.equal(process.arch, appleSilicon ? 'arm64' : 'x64', '请使用原生 Node.js')
  const name = build.productName + '-' + version + '-' + (appleSilicon ? 'arm64' : 'x64')
  const dmg = join(dist, name + '.dmg')
  const zip = join(dist, name + '.zip')
  const buildTime = fs.statSync(join(root, 'out/main/main.js')).mtimeMs
  for (const artifact of [dmg, zip]) {
    const stat = fs.lstatSync(artifact)
    assert.ok(stat.isFile() && stat.size > 0 && stat.mtimeMs >= buildTime, '缺少本次构建的有效产物：' + artifact)
    record('- 交付文件 `' + artifact + '`，版本 `' + version + '`，架构 `' + arch + '`，' +
      stat.size + ' 字节，SHA-256 `' + await sha256(artifact) + '`。')
  }

  const mount = join(work, 'mounted')
  const applications = join(work, 'Applications')
  const extracted = join(work, 'ZIP')
  const bundle = build.productName + '.app'
  for (const dir of [mount, applications, extracted]) fs.mkdirSync(dir)
  command(['/usr/bin/hdiutil', 'verify', dmg])
  signature(dmg, false)
  const dmgAppPath = join(applications, bundle)
  command(['/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg])
  try {
    command(['/usr/bin/ditto', join(mount, bundle), dmgAppPath])
  } finally {
    command(['/usr/bin/hdiutil', 'detach', mount])
  }
  command(['/usr/bin/unzip', '-tq', zip])
  command(['/usr/bin/ditto', '-x', '-k', zip, extracted])
  const dmgApp = await inspectApp(dmgAppPath, arch)
  const zipApp = await inspectApp(join(extracted, bundle), arch)
  assert.deepEqual([dmgApp.archiveHash, dmgApp.nativeHash], [zipApp.archiveHash, zipApp.nativeHash],
    '两种包装的应用代码或原生 SQLite 不一致')
  record('- 两份包装的 `app.asar` 和原生 SQLite 模块 SHA-256 分别一致。')

  const profiles = Object.fromEntries(['dmg-fresh', 'zip-fresh', 'dmg-legacy'].map((name) => {
    const path = join(work, name)
    fs.mkdirSync(path)
    return [name, path]
  }))
  const fresh = profiles['dmg-fresh']
  const saved = await runApp(dmgApp, fresh, 'DMG 首开与记账', writeFirstEntries)
  assert.ok(fs.existsSync(join(fresh, 'easyspends.db')))
  await runApp(dmgApp, fresh, 'DMG 退出后重开', async ({ snapshot, action }) => {
    const { ledger, balance } = await snapshot(saved.account)
    assert.deepEqual({ ledger, balance }, { ledger: saved.ledger, balance: saved.balance })
    await waitFor(() => action('nav', '收支明细'), '重开后导航到收支明细')
    await waitFor(async () => (await action('ledgerCount')) === 2, '重开时界面显示两条流水')
    record('- DMG 独立进程重开后，原流水 ID、金额和备注一致，余额仍为 10175 分。')
  })
  await runApp(zipApp, profiles['zip-fresh'], 'ZIP 独立首开', async ({ snapshot }) => {
    const { accountCount, categoryCount, ledger } = await snapshot()
    assert.deepEqual([accountCount, categoryCount, ledger], [2, 12, []])
    record('- ZIP 解包应用正常启动并通过生产 preload 读取空账本与 macOS Keychain 加密状态。')
  })

  const legacy = profiles['dmg-legacy']
  const legacyPath = createLegacy(legacy)
  const legacyHash = await sha256(legacyPath)
  const checkLegacy = async ({ snapshot }) => {
    const { accountCount, categoryCount, balance, ledger } = await snapshot('Legacy synthetic')
    assert.deepEqual([accountCount, categoryCount, balance, ledger], [1, 1, 8175, [
      { id: 9, type: 'expense', cents: 1825, origin: 'manual', account: 'Legacy synthetic', note: 'synthetic v1' }
    ]])
    const copies = fs.readdirSync(legacy).filter((name) => /^easyspends-pre-upgrade-.*\.db$/.test(name))
    assert.equal(copies.length, 1)
    assert.equal(await sha256(join(legacy, copies[0])), legacyHash, '升级保护副本必须与旧库一致')
    record('- v1 合成流水原 ID 仍可读取，余额 8175 分，新库已加密，旧库保护副本 SHA-256 与原文件一致。')
  }
  await runApp(dmgApp, legacy, 'DMG 旧库升级', checkLegacy)
  await runApp(dmgApp, legacy, 'DMG 升级后重开', checkLegacy)
  record('- 所有生命周期检查均读到了隔离目录中的加密账本。测试副本与账本在退出后清理。')
}

async function main() {
  assert.ok(Number.isSafeInteger(startupTimeout) && startupTimeout > 0, '启动等待时间必须是正整数毫秒')
  const prior = fs.readFileSync(report, 'utf8')
  const boundary = prior.indexOf('\n' + marker + '\n')
  assert.ok(boundary !== -1, '缺少 g08 宿主检查小节')
  const followingSection = prior.indexOf('\n## ', boundary + marker.length + 2)
  const remainder = followingSection === -1 ? '' : prior.slice(followingSection)
  let work
  let failure
  try {
    assert.equal(process.platform, 'darwin', '需要可启动 Electron 的 macOS 宿主会话')
    work = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'easyspends-package-')))
    await verify(work)
  } catch (error) {
    failure = error
    console.error(error)
  } finally {
    if (work) {
      try {
        fs.rmSync(work, { recursive: true, force: true })
      } catch (error) {
        failure ??= error
        record('- 临时目录清理失败 `' + work + '`。' + error.message)
      }
    }
    const status = failure ? '未通过' : '通过'
    const result = failure ? 1 : 0
    record('- `node scripts/verify-macos-package.cjs` 退出 `' + result + '`。')
    fs.writeFileSync(report, prior.slice(0, boundary) + '\n' + marker + '\n\n' +
      new Date().toISOString() + '。**' + status + '。**\n\n' +
      '运行器先执行 `pnpm dist:mac`，打包退出结果保存在运行器日志。以下为宿主对最终文件的实测。' +
      '应用从临时副本的可执行文件启动，验证本机运行。Gatekeeper 评估单独记录，安装流程未模拟浏览器下载后的隔离属性。' +
      (failure ? '\n\n失败原因：' + failure.message : '') + '\n\n' + evidence.join('\n\n') + '\n' + remainder)
    process.exitCode = result
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
