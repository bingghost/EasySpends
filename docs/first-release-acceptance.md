# EasySpends 首版验收记录

## g01-baseline · 开发与回归基线

2026-11-27，Asia/Bangkok。**通过。** 当前 Mac 为 Apple Silicon `arm64`，macOS `27.0.1`（`26A434`），Node `v22.23.2`（ABI `127`，Node-API `10`），pnpm `11.22.0`，Electron `43.4.1`（内置 Node `24.18.1`，ABI `148`，Node-API `10`）。版本取自 `sw_vers`、`uname -m`、`node -v`、`pnpm -v` 及 Electron 可执行文件的 `process.versions`，均退出 `0`。

| 实际命令 | 退出 | 关键预期和实测 |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | `0` | 类型检查通过。 |
| `pnpm build` | `0` | 生成主进程、preload 和 renderer，入口分别为 `out/main/main.js`、`out/preload/preload.cjs` 和 `out/renderer/index.html`。 |
| `node scripts/database-smoke.cjs` | `0` | 复跑原有数据库 smoke，合成收支净额为 996500 分，`quick_check` 返回 `ok`。 |
| `pnpm test:accounts` | `0` | 原有 SQL smoke 验证合成账户余额和转账。 |
| `pnpm test:ledger` | `0` | 原有 SQL smoke 验证合成流水及图表排除转账。 |
| `pnpm test:analytics` | `0` | 原有 SQL smoke 验证资产统计和预算超额。 |
| `pnpm test:automation` | `0` | 原有 SQL smoke 验证周期记录、导入及通知去重。 |
| `pnpm test:security` | `0` | 原有 smoke 验证临时 SQLite 文件加密、错误密钥拒绝和备份认证。 |
| `node --check scripts/electron-startup-smoke.cjs` | `0` | 启动检查脚本语法通过。 |
| `pnpm test:db`（本次沙箱内复跑） | `1` | 原有 smoke 和生产构建通过。Electron 收到 `SIGABRT`，renderer IPC 未执行。 |
| `pnpm test:db`（本次宿主） | `0` | 生产入口启动，读取新库账户和分类并核对加密文件头。 |
| `env -u ELECTRON_RENDERER_URL -u ELECTRON_RUN_AS_NODE pnpm exec electron . --user-data-dir="$profile" --hidden` | `1` | 使用 `mktemp -d /tmp/easyspends-g01-direct.XXXXXX` 创建的目录直接启动包入口，Electron 同样收到 `SIGABRT`，目录中未生成数据库。 |

### SQLite 和 preload

`file node_modules/better-sqlite3-multiple-ciphers/prebuilds/darwin-arm64.node` 返回原生 `arm64` Mach-O。以下独立探针退出 `0`，Electron 运行时加载该模块并从内存数据库读到 SQLite `3.53.4`。现有预编译件在两套运行时均可加载。生产主进程也在宿主测试中完成数据库初始化。

```sh
p=$(node -p 'require("electron")')
ELECTRON_RUN_AS_NODE=1 "$p" -p 'JSON.stringify(process.versions)'
ELECTRON_RUN_AS_NODE=1 "$p" -e 'const db = new (require("better-sqlite3-multiple-ciphers"))(":memory:"); console.log(JSON.stringify({electron:process.versions.electron,arch:process.arch,napi:process.versions.napi,sqlite:db.prepare("SELECT sqlite_version() AS version").get().version})); db.close()'
```

修复了 preload 产物和加载路径。原构建把 ESM 代码输出为 `preload.js`，而 Electron 按扩展名识别 ESM preload。现在显式输出 CommonJS `preload.cjs`。已检查产物使用 `require("electron")`，构建后的主进程指向 `.cjs`，两份产物的 `node --check` 均通过。 [Electron preload 文档](https://www.electronjs.org/docs/latest/tutorial/esm#preload-scripts)

### 启动环境与宿主复测

本次沙箱复跑的崩溃报告位于 `~/Library/Logs/DiagnosticReports/Electron-2026-11-27-125005.ips`，包含 `SIGABRT` 和 AppKit 的 `_RegisterApplication` 调用栈。先前生产包入口直启和 `test:db` 的崩溃报告位于同目录的 `Electron-2026-11-27-124737.ips` 和 `Electron-2026-11-27-124726.ips`。此前沙箱中的 `pnpm exec electron --version` 也收到 `SIGABRT`，该命令无需加载 EasySpends 入口。

`pnpm test:db` 每次重新构建并运行 `scripts/electron-startup-smoke.cjs`。脚本通过独立临时 Electron 用户目录载入 `package.json` 指定的生产主进程，从实际 preload IPC 读取新库默认数据，并核对 SQLite 文件位于该临时目录且文件头已加密。结束后清理临时目录。

运行器在宿主执行的 8 项命令全部退出 `0`，将本步标记为 `done`。生产启动实测如下，见 `.codex-tasks/runs/2026-11-27T05-49-00+00-00-46df35bc/check-3.out`。

```json
{"status":"passed","entry":"out/main/main.js","electron":"43.4.1","arch":"arm64","abi":"148","napi":"10","seededAccounts":2,"seededCategories":12,"ledgerEntries":0,"encrypted":true}
```

## g02-data-recovery · 旧库升级、加密与同机恢复

2026-11-27，Asia/Bangkok。**通过。** 运行器执行的四项检查均退出 `0`，覆盖真实 Electron 首次启动、safeStorage 同机恢复和独立进程重启。

| 实际命令 | 退出 | 关键预期和实测 |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | `0` | 生产代码类型检查通过。 |
| `pnpm build` | `0` | 生成 `out/main/main.js`、`out/preload/preload.cjs` 和 `out/renderer/index.html`。 |
| `pnpm test:security --node-only`（修复前） | `1` | 恢复之前已清空账户和分类的备份，预期两张表仍是空表。旧逻辑重新插入了 2 个账户和 12 个分类，快照断言失败。诊断输出位于 `/tmp/easyspends-g02-before-fix.log`。 |
| `pnpm test:security --node-only`（修复后） | `0` | 在原生 arm64 Node 中调用主进程共用的 `openDatabase`、迁移和 `BackupService`，使用替代的随机测试密钥。新库和升级库已加密，`emptySnapshotMatches` 为 `true`。 |
| `node --check scripts/security-smoke.cjs`、`node --check scripts/security-service-smoke.mjs` | 均为 `0` | 安全检查入口和服务回归脚本语法通过。 |
| `node scripts/database-smoke.cjs`、`pnpm test:accounts`、`pnpm test:ledger`、`pnpm test:analytics`、`pnpm test:automation` | 均为 `0` | 原有的数据库、账户、流水、分析和自动化冒烟通过，作为补充证据。 |
| `pnpm test:db`（宿主） | `0` | 生产 renderer 经 IPC 读到 2 个初始账户、12 个分类和空流水。未在系统对话框选定的备份路径在 IPC 被拒绝。 |
| `pnpm test:security`（宿主） | `0` | 替代密钥的 arm64 Node 回归及真实 `macos-keychain` 场景均通过。首次恢复和独立进程重启均报告 `emptySnapshotMatches: true` 和 `integrityCheck: ok`。 |

### 沙箱实测

- 旧库包含 2 个账户、2 个分类和 2 笔合成流水，其中 1 笔只在 WAL。升级和重新打开之后，全部流水字段、金额、账户与分类关联均与旧库快照一致。迁移版本为 1 至 5，重复打开保持相同快照，且只生成一份可独立打开的 `easyspends-pre-upgrade-*.db`。对含未知迁移校验值的旧库尝试升级后，原明文账本和保护副本均可读取，数据与旧库快照一致。
- 生产服务生成的 `.esb` 含 1 笔合成流水。篡改认证数据、使用另一把密钥、以及外层认证成功但内部 SQLite 密钥错误，均被拒绝。另一个连接占用 WAL 时，备份和恢复均被拒绝，已有备份内容不变。失败后能继续读写原库。成功恢复后重新打开所得全表快照与备份一致。加密的 `easyspends-pre-restore-*.db` 可独立打开，保有恢复前的 3 笔流水。SQLite `integrity_check` 返回 `ok`，外键检查返回空结果。
- 默认账户和分类现在仅在首次建库时随迁移一起提交。恢复合成空账本后重新打开，账户和分类分别为 0 行，快照与备份一致，包含 `sqlite_sequence`。恢复前另行创建的账户可从保护副本读到。
- 测试数据库、密钥文件与备份都位于系统临时目录 `easyspends-security-*/` 下的独立子目录。保护副本与对应测试库同目录，脚本验证后清理临时产物。stdout 只记录断言结果、条数和运行时信息。

### 宿主记录

运行器首次执行 `test:security` 时，临时测试入口在 Electron 内找不到 SQLite 模块，进程超时。临时入口链接项目依赖后重跑通过。宿主的真实 Electron 恢复与重启结果见 `.codex-tasks/runs/2026-11-27T05-58-15+00-00-e39fc141/check-4.out`。重启后恢复账本、升级账本和保护副本均与预期快照一致。

## g03-edit-transactions · 手工收支更正

2026-11-27，Asia/Bangkok。**通过。** 运行器的 5 项检查和独立的 `pnpm test:security` 复测均退出 `0`，涵盖生产服务、Electron 界面和独立进程重启。

| 实际命令 | 退出 | 关键预期和实测 |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | `0` | 主进程、preload 和 renderer 类型检查通过。 |
| `pnpm build` | `0` | 生成 `out/main/main.js`、`out/preload/preload.cjs` 和 `out/renderer/index.html`。 |
| `pnpm test:ledger --node-only` | `0` | 生产财务服务在合成加密账本中更新同一笔支出和同一笔收入，11 组无效更新逐次比对流水和汇总均无变化。导入、周期记录的更新被拒绝，转账继续通过转账服务入账。重新打开后更正保留，从合成 v5 库升级后来源分组一致，`integrity_check` 为 `ok`。 |
| `pnpm test:accounts`、`pnpm test:analytics`、`pnpm test:automation`、`node scripts/database-smoke.cjs` | 均为 `0` | 原有的账户、预算分析、自动化和数据库 smoke 提供补充证据。 |
| `pnpm test:security --node-only` | `0` | 加密库升级到 v6 后，v1 的原始流水字段、恢复快照和预恢复保护副本仍通过断言。 |
| `node --check` 分别检查 `scripts/ledger-edit-check.cjs`、`scripts/ledger-service-smoke.mjs`、`scripts/ledger-electron-smoke.cjs`、`scripts/security-service-smoke.mjs` | 均为 `0` | 检查脚本语法通过。 |
| `pnpm test:ledger`（宿主） | `0` | `electron-edit` 和 `electron-restart` 均通过。已核对收支回填、取消、主进程拒绝无效金额、保存后刷新、其他来源的入口以及重启后原记录的更正值。 |

### 生产服务实测

- 合成支出从本月旧分类的 1,825 分更正为上月新分类的 2,675 分。两账户余额从 `[-1825, 0]` 变为 `[0, -2675]` 分，本月支出归零，上月支出为 2,675 分，本月和上月预算已用金额从 `[1825, 0]` 变为 `[0, 2675]` 分。记录 ID 和创建时间一致。
- 收入可在原账户和分类已归档时更正金额及备注。主进程允许保留原归档对象，并拒绝把记录移入其他归档对象。
- v6 为收支记录保存来源。旧导入记录从导入关联表识别，旧周期流水从固定系统备注识别。旧版手工备注若恰好用了相同的系统文字，升级时也会归到周期流水。新手工记录由保存的来源判断，使用相同备注也可编辑。

### 宿主实测

宿主界面核对到本月收入 3,200 分、本月支出 0 分和上月支出 2,345 分，本月和上月预算已用分别为 0、2,345 分，与预期一致。加入额外来源的合成流水后，独立重启仍读到相同的两个手工记录 ID，余额为 `[2500, -1945]` 分。日志见 `.codex-tasks/runs/2026-11-27T06-00-44+00-00-ad2b0de7/check-3.out`。测试只使用独立临时目录，退出时清理。生产构建产物位于 `out/`。

## g04-import-recovery · 账单预览、失败重试和整批撤销

2026-11-27，Asia/Bangkok。**通过。** 运行器执行的 5 项检查均退出 `0`，`pnpm test:automation` 的生产服务和真实 Electron 界面阶段均通过。

| 实际命令 | 退出 | 关键预期和实测 |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | `0` | 主进程、preload 和 renderer 类型检查通过。 |
| `pnpm build` | `0` | 生成 `out/main/main.js`、`out/preload/preload.cjs` 和 `out/renderer/index.html`。 |
| `pnpm test:automation --node-only` | `0` | arm64 Node 调用生产导入、撤销、账户和预算服务。三种账单均可预览和入账，预览无写入，重复提交无新增流水。四条合成流水通过三个入口入账。 |
| `pnpm test:ledger --node-only`、`pnpm test:security --node-only` | 均为 `0` | 生产服务的流水编辑、加密迁移和恢复回归通过。安全检查验证迁移版本 1 至 7。 |
| `pnpm test:accounts`、`pnpm test:analytics`、`node scripts/database-smoke.cjs` | 均为 `0` | 账户、预算分析和数据库冒烟通过。 |
| `node --check`（`scripts/automation-smoke.cjs`、`scripts/import-electron-smoke.cjs`、`scripts/import-fixtures.mjs`、`scripts/import-service-smoke.mjs`）和 `git diff --check` | 均为 `0` | 检查脚本语法与差异空白检查通过。 |
| `pnpm test:db`、`pnpm test:automation`（宿主） | 均为 `0` | 真实 Electron 启动通过。三种文件从生产界面完成预览、取消和入账。撤销范围、取消、重复操作和重新入账均通过实测。 |

生产服务回归在第二行写去重键时、更新批次完成状态时和保存撤销状态时分别注入 SQLite 错误。每次失败后，流水、去重键、余额与预算均和操作前一致。撤销拒绝过期范围以及指向手工流水的异常关联。v6 样本升级保留了已有批次和关联，撤销保留原入账条数和创建时间，并记录撤销条数和时间。重复撤销不影响后来重新导入的流水。重新打开账本后，余额、预算和撤销记录保持一致，SQLite 完整性与外键检查通过。

支付宝失败前、重试成功后、撤销后、再次导入后的实测 `[账户余额, 本月预算已用]`（分）分别为 `[-875,875]`、`[-250,1250]`、`[-875,875]`、`[-250,1250]`。手工、CSV 和微信流水均逐条与撤销前快照比对。

界面实测的 `[账户余额, 本月预算已用]`（分）在撤销前、撤销后、重新导入后分别为 `[-250,1250]`、`[-875,875]`、`[-250,1250]`。日志见 `.codex-tasks/runs/2026-11-27T06-08-23+00-00-a4c4f1e7/check-4.out`。回归入口为 `scripts/automation-smoke.cjs`，账单样本位于 `scripts/import-fixtures.mjs`。测试用独立临时目录并在结束后清理。

## g05-recurring · 周期补跑、失败重试与托盘调度

2026-11-27，Asia/Bangkok。**通过。** 类型检查、构建和宿主 `pnpm test:automation` 均退出 `0`，包括真实 Electron 重启、托盘计时和失败重试。

| 实际命令 | 退出 | 关键预期和实测 |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | `0` | 主进程、preload 和 renderer 类型检查通过。 |
| `pnpm build` | `0` | 生成 `out/main/main.js`、`out/preload/preload.cjs` 和 `out/renderer/index.html`。 |
| `pnpm test:automation --node-only` | `0` | arm64 Node 调用生产迁移、周期服务和通知服务。逐月补跑、暂停与恢复、失败隔离、重试、重复执行、通知不可用与去重均通过。既有生产导入回归也通过。 |
| `pnpm test:ledger --node-only`、`pnpm test:security --node-only` | 均为 `0` | 既有生产流水和加密恢复回归通过，安全回归核对版本 1 至 8。 |
| `pnpm test:accounts`、`pnpm test:analytics`、`node scripts/database-smoke.cjs` | 均为 `0` | 账户、分析及原数据库冒烟通过。 |
| `node --check` 检查自动化入口、两份周期回归及本步更新的流水和安全脚本，另执行 `git diff --check` | 均为 `0` | 检查脚本语法和差异空白通过。 |
| `pnpm test:automation`（宿主） | `0` | 生产窗口隐藏后，60 秒生产计时器完成入账。调用托盘的打开动作后，在同一窗口看到了结果。双次执行和再点一次的新增笔数为 `[[1,0],0]`，四批有效入账各有一条应用内通知事件。 |

- 规则以本机日期为准，从保存的下次执行日期开始，按原账期补齐所有已到期月份。每条规则每月最多一笔。设每月 31 日时，沙箱实测重开后补记 `2028-02-29`、`2028-03-31`、`2028-04-30`，下次执行为 `2028-05-31`。暂停规则保留 `2028-01-31`，重新启用后补记 1 月和 2 月。
- 在第二笔流水写入后、保存下次执行日期时注入 SQLite 错误。失败规则两笔流水全部回滚，仍待执行 `2029-01-31`，失败原因在重开后可读。另一条规则照常入账。重试补记 `2029-01-31` 和 `2029-02-28`，下次日期为 `2029-03-31`，随后重复执行新增 0 笔。两批独立成功执行各记录一条通知事件，模拟桌面发布失败时流水仍在，重复通知调用无新增事件。
- v8 保留旧规则的下次执行日期。旧版本缺少每笔周期流水与规则的关联，已运行规则从旧下次日期的前一个月起记录已处理月份。沙箱合成 v7 样本经升级后保留原流水且重复执行新增 0 笔。旧库历史如曾手动回拨日期，无法从现有数据精确还原当时各规则已执行的账期。
- 沙箱日志位于 `/tmp/easyspends-g05-evidence.1oAZGO/`。检查入口为 `scripts/automation-smoke.cjs`，两个周期回归位于 `scripts/recurring-service-smoke.mjs` 与 `scripts/recurring-electron-smoke.cjs`。检查使用 `easyspends-automation-*/` 下的独立临时目录和合成数据，退出后清理。宿主检查输出各阶段的 JSON 断言证据与退出码，无需改动实际登录项。
- 宿主重启补记了 `2026-09-30` 和 `2026-10-31`，下一笔为 `2026-11-30`。宿主窗口隐藏计时补记了 `2026-11-27` 的合成规则，下一笔为 `2026-12-31`。失败规则重试后补记了相同的 9 月与 10 月账期。日志见 `.codex-tasks/runs/2026-11-27T06-15-50+00-00-d228cd3f/check-3.out`。本步实测应用内通知事件，macOS 桌面横幅由系统管理。

## g06-core-acceptance · 日常使用与逐分对账

**通过。** 运行器的类型检查、生产构建、六项冒烟和整套宿主桌面回归均退出 `0`。

| 实际命令 | 退出 | 关键预期和实测 |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | `0` | 主进程、preload 和 renderer 类型检查通过。 |
| `pnpm build` | `0` | 生成 `out/main/main.js`、`out/preload/preload.cjs` 和 `out/renderer/index.html`。 |
| `node scripts/database-smoke.cjs`、`pnpm test:accounts`、`pnpm test:analytics` | 均为 `0` | 数据库、账户转账、预算和分析冒烟通过。完整 `pnpm test:db` 仍由宿主执行。 |
| `pnpm test:ledger --node-only`、`pnpm test:automation --node-only`、`pnpm test:security --node-only` | 均为 `0` | 手工更正、三种账单导入与撤销、周期补跑、加密升级和恢复的沙箱检查通过。三个命令的 Electron 阶段待宿主执行。 |
| `node /tmp/easyspends-g06-evidence.ZQlYcP/fixtures.cjs "$profile"` | `0` | 以 `mktemp -d` 生成独立服务目录，通过生产服务复跑同一份合成账本。下表全部分值一致，预览、撤销、周期重复执行、恢复前后重开及数据库完整性断言通过。首次探针误用 preload 方法名调用服务并退出 `1`，改用生产服务的 `revokeBatch` 后重跑通过。 |
| `node --check scripts/electron-core-acceptance.cjs`、`git diff --check` | 均为 `0` | 宿主脚本语法和改动空白检查通过。 |
| `node scripts/electron-core-acceptance.cjs`（宿主） | `0` | 三个独立 Electron 进程全部通过。首开、两次重启、托盘重开、通知权限反馈、加密备份和恢复刷新均有实测。日志见 `.codex-tasks/runs/2026-11-27T06-25-17+00-00-85d7180b/check-9.out`。 |

### 固定账本

A、B 期初余额为 10,000、2,500 分。收入 4,575 分，支出从 1,825 更正为 2,370 分。A 向 B 转账 3,025 分。导入并撤销 765 分支出。B 的周期规则入账 345 分，第二次执行新增 0 笔。预算设为 4,500 分，改到 3,200 分并备份。备份后再支出 125 分并将预算降至 2,800 分，重开后恢复备份。所有交易落在执行当日本机账期。生产服务、宿主界面和 preload 汇总实测均与下表一致。

| 检查点 | A、B 余额 | 收入、支出、结余 | 预算上限、已用、剩余 | 净资产 | 流水条数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 首开空账本 | 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 0 | 0 |
| 建账户和分类 | 10000 / 2500 | 0 / 0 / 0 | 0 / 0 / 0 | 12500 | 0 |
| 初始预算 | 10000 / 2500 | 0 / 0 / 0 | 4500 / 0 / 4500 | 12500 | 0 |
| 手工记账 | 12750 / 2500 | 4575 / 1825 / 2750 | 4500 / 1825 / 2675 | 15250 | 2 |
| 更正 | 12205 / 2500 | 4575 / 2370 / 2205 | 4500 / 2370 / 2130 | 14705 | 2 |
| 转账 | 9180 / 5525 | 4575 / 2370 / 2205 | 4500 / 2370 / 2130 | 14705 | 3 |
| 导入 | 8415 / 5525 | 4575 / 3135 / 1440 | 4500 / 3135 / 1365 | 13940 | 4 |
| 撤销导入 | 9180 / 5525 | 4575 / 2370 / 2205 | 4500 / 2370 / 2130 | 14705 | 3 |
| 周期入账 | 9180 / 5180 | 4575 / 2715 / 1860 | 4500 / 2715 / 1785 | 14360 | 4 |
| 调整预算并备份 | 9180 / 5180 | 4575 / 2715 / 1860 | 3200 / 2715 / 485 | 14360 | 4 |
| 备份后改动 | 9055 / 5180 | 4575 / 2840 / 1735 | 2800 / 2840 / -40 | 14235 | 5 |
| 恢复后及重启 | 9180 / 5180 | 4575 / 2715 / 1860 | 3200 / 2715 / 485 | 14360 | 4 |

### 宿主复跑与产物

- `scripts/electron-core-acceptance.cjs` 已接入本步现有 checks。生产 renderer 中点击表单控件与操作按钮，读取界面金额并转回整数分，与 preload 返回的账本、预算和资产数据对账。修复新建收支与转账默认日期采用 UTC 的问题，检查表单默认日期与本机日期相同。
- 托盘检查关闭真实窗口，确认隐藏并调用原生托盘菜单绑定的打开动作，核对同一窗口及账本。备份和恢复由脚本在系统对话框边界提供临时路径和确认答案。renderer、IPC 选定路径校验、同机密钥链、文件加密、恢复和页面刷新走生产入口。系统对话框内的鼠标操作不在自动检查覆盖范围内。
- 本地通知页面显示本次运行最近一次桌面通知的系统结果。宿主检查验证真实通知中心的新事件和界面反馈，或者记录系统拒绝、签名限制及桌面能力缺失时实际返回的可见反馈和受影响项目。仅出现应用内通知历史、系统状态无回应、或无法解释的发送错误会使检查退出非零。 [Electron Notification API](https://www.electronjs.org/docs/latest/api/notification) [Electron 43.4.1 macOS 通知实现](https://github.com/electron/electron/blob/v43.4.1/shell/browser/notifications/mac/cocoa_notification.mm)
- 沙箱检查日志位于 `/tmp/easyspends-g06-evidence.ZQlYcP/`，固定账本生产服务对账见 `fixtures.log`。宿主脚本把预期、实际 IPC 金额、UI 金额、renderer 控制台和每个子进程退出结果写到 stdout/stderr，由外层运行器保留。宿主使用独立 `easyspends-core-*/` 临时用户目录，内含 `core-synthetic.esb`、`acceptance-snapshot.json` 和加密保护副本，结束时清理。
- 宿主返回本地化的 `UNErrorDomain` 错误 `1`。本机 macOS SDK 的 `UNError.h` 将它定义为 `UNErrorCodeNotificationsNotAllowed`。界面显示了系统错误和系统通知设置入口指引，应用内仍有周期通知事件。本次验收覆盖权限反馈，宿主未显示桌面通知横幅。 [Apple 通知错误定义](https://developer.apple.com/documentation/usernotifications/unerror/code/notificationsnotallowed?language=objc)
- 修复生产 renderer 缺少内容安全策略的问题。正式构建限制脚本来源并禁止 renderer 任意连接，保留现有字体加载。加固后重跑实际 Electron 对账，三次启动、数据恢复和权限反馈均通过。

## g07-user-guide · 安装、记账、导入与同机恢复指南

2026-11-27，Asia/Bangkok。**通过。** 产物为 [README.md](../README.md) 和本记录。使用指南包含安装、首次使用、周期补跑和加密恢复的操作入口和示例。

| 实际命令 | 退出 | 关键预期和实测 |
| --- | --- | --- |
| `uname -m` | `0` | 本机实测 `arm64`，与 g06 的 Electron 生产入口架构一致。 |
| `node --input-type=module`（本步临时探针） | `0` | README 的 3 个本地链接均存在，开发、构建、打包和安全回归命令均对应 `package.json`。读取 README 里的 CSV 原文，经生产 `FinanceService` 和 `ImportService` 执行示例。预览统计为 1 条可导入、0 条重复、0 条错误，且余额未变。首笔支出、导入、撤销后余额分别为 8,175、7,410、8,175 分，撤销后只保留手工流水。临时探针与合成账本已清理。 |
| `pnpm test:automation --node-only` | `0` | 三种来源预览、去重和整批撤销通过。短月、暂停恢复、失败隔离和重试均与指南一致。故障注入阶段输出预期的合成报错。 |
| `pnpm test:security --node-only` | `0` | 用测试密钥复核备份认证、错误密钥拒绝、保护副本和恢复后快照。真实 macOS 钥匙链证据见 g02 和 g06 宿主日志。 |
| `node --input-type=module`（本地链接终检） | `0` | 从各文档所在目录解析链接，README 的 3 个本地链接和本记录新增的 1 个本地链接均可访问。 |
| `git diff --check -- README.md docs/first-release-acceptance.md`（沙箱预检） | `0` | 差异空白检查通过。 |
| `git diff --check -- README.md docs/first-release-acceptance.md`（运行器） | `0` | g07 的计划检查通过。 |

### 按指南复核

- 逐项对照 `src/App.tsx`、账户和收支表单、`src/features/automation.tsx`、`src/features/settings.tsx`、`electron/main.ts`，核实导航、按钮、系统确认文字和托盘行为。g06 运行器的 9 项检查均退出 0。其 `node scripts/electron-core-acceptance.cjs` 日志为 `.codex-tasks/runs/2026-11-27T06-25-17+00-00-85d7180b/check-9.out`，实测建账、手工收支、导入撤销、托盘重开和同机恢复刷新。三个进程均退出 0，恢复后重开仍为 4 条合成流水，预算剩余 485 分。桌面通知的实测结果为权限失败反馈。宿主回归由脚本为原生文件对话框提供临时路径和确认选项。
- 代码确认数据库位于 Electron `userData` 下，文件名为 `easyspends.db`，原 `.database-key` 由 macOS 钥匙串保护。指南以设置页显示的实际路径为准。宿主回归在隔离目录验证了数据库文件和同机恢复。
- 核对 `package.json` 的 `pnpm dist:mac`、DMG/ZIP 目标和输出目录 `dist/`。最终包的架构、签名、公证、SHA-256 和隔离目录启动结果见 g08。

## g08-macos-package · macOS 安装包

本机为 Apple Silicon，原生架构为 `arm64`。本地打包配置指定 ad hoc 应用签名，关闭 Hardened Runtime 和自动公证。实际签名、Gatekeeper 与公证状态以宿主命令输出为准。打包文件保留在 `dist/`，Git 忽略该目录。

| 沙箱中实际命令 | 退出 | 实测 |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | `0` | 主进程、preload 与 renderer 类型检查通过。 |
| `pnpm build` | `0` | 生成 5 个生产文件。宿主检查逐字节比对两个安装包的应用归档与这些构建入口及资源。 |
| `pnpm test:ledger --node-only` | `0` | 生产服务写入与重开、来源迁移和完整性检查通过。 |
| `pnpm test:security --node-only` | `0` | 生产服务通过旧库加密升级、保护副本、恢复与故障回归。 |
| `node`（打包验收脚本的合成预检） | `0` | 管道解析通过分片响应检查。用同一 v1 账本夹具调用生产数据库入口，实测升级到 v8、两次打开完整性正常、流水来源为 `manual`、保护副本 SHA-256 与升级前一致。 |
| `node --check scripts/verify-macos-package.cjs`、`node --check scripts/electron-core-acceptance.cjs`、`git diff --check` | 均为 `0` | 验收脚本语法和差异空白检查通过。 |

运行器执行 `pnpm dist:mac` 退出 `0`，最终日志位于 `.codex-tasks/runs/2026-11-27T06-54-18+00-00-c8193643/`。其中 `check-3.out` 记录 Electron 43.4.1、`arm64`、DMG 和 ZIP 的输出路径以及关闭公证的结果，`check-4.out` 记录最终产物验收。包内 SQLite 来自依赖自带的 `prebuilds/darwin-arm64.node`，验证器按实际装入的文件核验。

首次启动包内应用时，临时目录中只有 Electron 单实例锁。进程取样显示它在 `SecItemCopyMatching → SecKeychainItemCopyContent` 等待，系统同时启动了 SecurityAgent，随后 renderer 连接超时。后续宿主复测完成了全部五次启动和正常退出，详见下节。复跑遇到钥匙串确认提示时，可通过 `EASYSPENDS_PACKAGE_STARTUP_TIMEOUT_MS` 延长等待时间。

交付复核中，`shasum -a 256 dist/EasySpends-0.1.0-arm64.dmg dist/EasySpends-0.1.0-arm64.zip` 退出 `0`，现存文件的 SHA-256 与下节通过记录一致。`hdiutil verify dist/EasySpends-0.1.0-arm64.dmg` 和 `unzip -tq dist/EasySpends-0.1.0-arm64.zip` 再次退出 `0`。DMG 本身无签名，应用为 ad hoc 签名，未验证到公证票据。Gatekeeper 的分发信任评估拒绝，宿主临时副本可运行。

### g08 宿主检查

2026-11-27T06:56:08.385Z。**通过。**

运行器先执行 `pnpm dist:mac`，打包退出结果保存在运行器日志。以下为宿主对最终文件的实测。应用从临时副本的可执行文件启动，验证本机运行。Gatekeeper 评估单独记录，安装流程未模拟浏览器下载后的隔离属性。

- `/usr/bin/uname -m` 退出 `0`

  ~~~text
  arm64
  ~~~

- `/usr/sbin/sysctl -in hw.optional.arm64` 退出 `0`

  ~~~text
  1
  ~~~

- 交付文件 `/Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg`，版本 `0.1.0`，架构 `arm64`，139580506 字节，SHA-256 `ec3c5b0265a09176aecbe90bdf4c47855445548ca7b78453bd7bd275d8306c0b`。

- 交付文件 `/Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.zip`，版本 `0.1.0`，架构 `arm64`，137509930 字节，SHA-256 `96048c81d96212eb7763b5f8a04169bc8b8875ba2cada536b41601f38d60927b`。

- `/usr/bin/hdiutil verify /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg` 退出 `0`

  ~~~text
  正在检查“Protective Master Boot Record（MBR：0）”的校验和…
  Protective Master Boot Record（MBR：0）：已验证CRC32 $66EC817B
  正在检查“GPT Header（Primary GPT Header：1）”的校验和…
      GPT Header（Primary GPT Header：1）：已验证CRC32 $C844384C
  正在检查“GPT Partition Data（Primary GPT Table：2）”的校验和…
  GPT Partition Data（Primary GPT Table：已验证CRC32 $7DFC28B0
  正在检查“（Apple_Free：3）”的校验和…
                        （Apple_Free：3）：已验证CRC32 $00000000
  正在检查“disk image（Apple_HFS：4）”的校验和…
               disk image（Apple_HFS：4）：已验证CRC32 $DFA844E6
  正在检查“（Apple_Free：5）”的校验和…
                        （Apple_Free：5）：已验证CRC32 $00000000
  正在检查“GPT Partition Data（Backup GPT Table：6）”的校验和…
  GPT Partition Data（Backup GPT Table：：已验证CRC32 $7DFC28B0
  正在检查“GPT Header（Backup GPT Header：7）”的校验和…
       GPT Header（Backup GPT Header：7）：已验证CRC32 $1627A257
  已验证CRC32 $44F01FE4
  hdiutil: verify: checksum of "/Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg" is VALID
  ~~~

- `/usr/bin/codesign -dv --verbose=4 /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg` 退出 `1`

  ~~~text
  /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg: code object is not signed at all
  ~~~

- `/usr/bin/xcrun stapler validate /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg` 退出 `65`

  ~~~text
  Processing: /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg
  EasySpends-0.1.0-arm64.dmg does not have a ticket stapled to it.
  ~~~

- `/usr/sbin/spctl --assess --type open --context context:primary-signature --verbose=4 /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg` 退出 `3`

  ~~~text
  /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg: rejected
  source=no usable signature
  ~~~

- `/Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg` 签名为 未签名，未验证到公证票据。Gatekeeper 和 stapler 的原始结果见上。

- `/usr/bin/hdiutil attach -readonly -nobrowse -mountpoint /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/mounted /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.dmg` 退出 `0`

  ~~~text
  预计CRC32 $44F01FE4
  /dev/disk8          	GUID_partition_scheme
  /dev/disk8s1        	Apple_HFS                      	/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/mounted
  hdiutil: WARNING: 'hdiutil attach -readonly -nobrowse -mountpoint ...' is deprecated. Please use 'diskutil image attach --readOnly --mountOptions nobrowse --mountPoint ...' instead.
  ~~~

- `/usr/bin/ditto /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/mounted/EasySpends.app /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app` 退出 `0`

- `/usr/bin/hdiutil detach /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/mounted` 退出 `0`

  ~~~text
  "disk8" ejected.
  hdiutil: WARNING: 'hdiutil detach ...' is deprecated. Please use 'diskutil eject ...' instead.
  ~~~

- `/usr/bin/unzip -tq /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.zip` 退出 `0`

  ~~~text
  No errors detected in compressed data of /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.zip.
  ~~~

- `/usr/bin/ditto -x -k /Users/bobby/Bobby/project/EasySpends/dist/EasySpends-0.1.0-arm64.zip /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP` 退出 `0`

- `/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/Info.plist` 退出 `0`

  ~~~text
  com.easyspends.app
  ~~~

- `/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/Info.plist` 退出 `0`

  ~~~text
  0.1.0
  ~~~

- `/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/Info.plist` 退出 `0`

  ~~~text
  EasySpends
  ~~~

- `/usr/bin/lipo -archs /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/MacOS/EasySpends` 退出 `0`

  ~~~text
  arm64
  ~~~

- `/usr/bin/lipo -archs /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3-multiple-ciphers/prebuilds/darwin-arm64.node` 退出 `0`

  ~~~text
  arm64
  ~~~

- `/usr/bin/codesign -dv --verbose=4 /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app` 退出 `0`

  ~~~text
  Executable=/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/MacOS/EasySpends
  Identifier=com.easyspends.app
  Format=app bundle with Mach-O thin (arm64)
  CodeDirectory v=20400 size=427 flags=0x2(adhoc) hashes=3+7 location=embedded
  VersionPlatform=1
  VersionMin=786432
  VersionSDK=1705216
  Hash type=sha256 size=32
  CandidateCDHash sha256=11eee86561aef60e1fd9a18883879dcf6ec87fa3
  CandidateCDHashFull sha256=11eee86561aef60e1fd9a18883879dcf6ec87fa33763ee6f65c0fd9ebce2b420
  Hash choices=sha256
  CMSDigest=11eee86561aef60e1fd9a18883879dcf6ec87fa33763ee6f65c0fd9ebce2b420
  CMSDigestType=2
  Executable Segment base=0
  Executable Segment limit=16384
  Executable Segment flags=0x1
  Page size=16384
  CDHash=11eee86561aef60e1fd9a18883879dcf6ec87fa3
  Signature=adhoc
  Info.plist entries=32
  TeamIdentifier=not set
  Sealed Resources version=2 rules=13 files=76
  Internal requirements count=0 size=12
  Total signatures=1
  Chosen signature=1
  ~~~

- `/usr/bin/codesign --verify --deep --strict /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app` 退出 `0`

- `/usr/bin/xcrun stapler validate /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app` 退出 `65`

  ~~~text
  Processing: /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app
  EasySpends.app does not have a ticket stapled to it.
  ~~~

- `/usr/sbin/spctl --assess --type execute --verbose=4 /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app` 退出 `3`

  ~~~text
  /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app: rejected
  ~~~

- `/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app` 签名为 ad hoc，未验证到公证票据。Gatekeeper 和 stapler 的原始结果见上。

- `/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app` 的 5 个生产构建文件与本次 `out/` 逐字节一致。

- `/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app/Contents/Info.plist` 退出 `0`

  ~~~text
  com.easyspends.app
  ~~~

- `/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app/Contents/Info.plist` 退出 `0`

  ~~~text
  0.1.0
  ~~~

- `/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app/Contents/Info.plist` 退出 `0`

  ~~~text
  EasySpends
  ~~~

- `/usr/bin/lipo -archs /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app/Contents/MacOS/EasySpends` 退出 `0`

  ~~~text
  arm64
  ~~~

- `/usr/bin/lipo -archs /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app/Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3-multiple-ciphers/prebuilds/darwin-arm64.node` 退出 `0`

  ~~~text
  arm64
  ~~~

- `/usr/bin/codesign -dv --verbose=4 /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app` 退出 `0`

  ~~~text
  Executable=/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app/Contents/MacOS/EasySpends
  Identifier=com.easyspends.app
  Format=app bundle with Mach-O thin (arm64)
  CodeDirectory v=20400 size=427 flags=0x2(adhoc) hashes=3+7 location=embedded
  VersionPlatform=1
  VersionMin=786432
  VersionSDK=1705216
  Hash type=sha256 size=32
  CandidateCDHash sha256=11eee86561aef60e1fd9a18883879dcf6ec87fa3
  CandidateCDHashFull sha256=11eee86561aef60e1fd9a18883879dcf6ec87fa33763ee6f65c0fd9ebce2b420
  Hash choices=sha256
  CMSDigest=11eee86561aef60e1fd9a18883879dcf6ec87fa33763ee6f65c0fd9ebce2b420
  CMSDigestType=2
  Executable Segment base=0
  Executable Segment limit=16384
  Executable Segment flags=0x1
  Page size=16384
  CDHash=11eee86561aef60e1fd9a18883879dcf6ec87fa3
  Signature=adhoc
  Info.plist entries=32
  TeamIdentifier=not set
  Sealed Resources version=2 rules=13 files=76
  Internal requirements count=0 size=12
  Total signatures=1
  Chosen signature=1
  ~~~

- `/usr/bin/codesign --verify --deep --strict /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app` 退出 `0`

- `/usr/bin/xcrun stapler validate /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app` 退出 `65`

  ~~~text
  Processing: /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app
  EasySpends.app does not have a ticket stapled to it.
  ~~~

- `/usr/sbin/spctl --assess --type execute --verbose=4 /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app` 退出 `3`

  ~~~text
  /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app: rejected
  ~~~

- `/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app` 签名为 ad hoc，未验证到公证票据。Gatekeeper 和 stapler 的原始结果见上。

- `/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app` 的 5 个生产构建文件与本次 `out/` 逐字节一致。

- 两份包装的 `app.asar` 和原生 SQLite 模块 SHA-256 分别一致。

- DMG 首开与记账 启动 `"/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/MacOS/EasySpends" "--user-data-dir=/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/dmg-fresh" "--remote-debugging-pipe"`。

- DMG 首开有 2 个初始账户、12 个分类，流水为空。按指南建立 10000 分期初余额并通过表单写入支出 1825 分、收入 2000 分，界面和 IPC 均读到余额 10175 分。

- DMG 首开与记账 进程退出结果 `{"code":0,"signal":null}`。

- DMG 退出后重开 启动 `"/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/MacOS/EasySpends" "--user-data-dir=/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/dmg-fresh" "--remote-debugging-pipe"`。

- DMG 独立进程重开后，原流水 ID、金额和备注一致，余额仍为 10175 分。

- DMG 退出后重开 进程退出结果 `{"code":0,"signal":null}`。

- ZIP 独立首开 启动 `"/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/ZIP/EasySpends.app/Contents/MacOS/EasySpends" "--user-data-dir=/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/zip-fresh" "--remote-debugging-pipe"`。

- ZIP 解包应用正常启动并通过生产 preload 读取空账本与 macOS Keychain 加密状态。

- ZIP 独立首开 进程退出结果 `{"code":0,"signal":null}`。

- `/usr/bin/sqlite3 -bail /private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/dmg-legacy/easyspends.db` 退出 `0`

- 用系统 SQLite 创建 v1 三表明文合成账本，含 10000 分期初余额和一笔 1825 分支出。

- DMG 旧库升级 启动 `"/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/MacOS/EasySpends" "--user-data-dir=/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/dmg-legacy" "--remote-debugging-pipe"`。

- v1 合成流水原 ID 仍可读取，余额 8175 分，新库已加密，旧库保护副本 SHA-256 与原文件一致。

- DMG 旧库升级 进程退出结果 `{"code":0,"signal":null}`。

- DMG 升级后重开 启动 `"/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/Applications/EasySpends.app/Contents/MacOS/EasySpends" "--user-data-dir=/private/var/folders/m_/91rtbzq1447gjwq8_hyqscdw0000gn/T/easyspends-package-bUTCvN/dmg-legacy" "--remote-debugging-pipe"`。

- v1 合成流水原 ID 仍可读取，余额 8175 分，新库已加密，旧库保护副本 SHA-256 与原文件一致。

- DMG 升级后重开 进程退出结果 `{"code":0,"signal":null}`。

- 所有生命周期检查均读到了隔离目录中的加密账本。测试副本与账本在退出后清理。

- `node scripts/verify-macos-package.cjs` 退出 `0`。
