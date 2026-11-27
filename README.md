# EasySpends

EasySpends 是一个 **macOS 优先、Electron 驱动、本地优先**的个人财务管理应用。第一版以 [ezBookkeeping](https://github.com/mayswind/ezbookkeeping) 的轻量、自托管、多账户、多币种与移动适配思路为主要参考，同时吸收 Actual 的本地优先预算理念和 Money Manager Ex 的 SQLite 本地数据路线。

## 当前能力

当前版本已经形成可运行的本地记账闭环。应用支持收入/支出记录、现金账户和银行卡账户、收入/支出分类、日期与备注、月度收入/支出/结余概览、账户余额计算、最近收支列表、记录删除以及打开本地数据目录。现在还支持收支分类的创建、读取、编辑、归档、恢复和安全删除；已被交易使用的分类不能物理删除，只能归档，历史交易不会受到影响。账户模块支持现金、银行卡、支付宝、微信、信用卡、投资账户和贷款账户，支持账户 CRUD、归档恢复、账户余额统计、账户之间转账和转账历史查看。流水模块将收入、支出和转账统一展示，支持类型筛选、关键词搜索、流水删除，以及按月和按周的收入/支出柱状趋势图。资产分析模块提供最近 12 个月资产净值趋势、总资产、总负债和多账户资产占比饼图。预算模块支持为每个支出分类设置月度预算上限、提醒阈值和备注，并在达到阈值或发生超支时显示应用内提醒。自动化中心支持按月执行的定期自动记账、通用 CSV/微信/支付宝导出账单导入、外部流水去重，以及预算超支、大额支出异常和周期记账完成的 macOS 本地桌面通知。

## 安装 macOS 本地版

首版的目标是当前验收 Mac 的原生架构 Apple Silicon（`arm64`）。在终端运行 `uname -m` 可以确认本机架构。Intel Mac 和通用二进制包尚未验收。

1. 在首版验收记录的打包小节查找最终 DMG、ZIP 的路径、版本和 SHA-256。从源码构建时，在仓库根目录运行 `./build.sh`。构建成功后，在 `dist/` 找到 `EasySpends-*.dmg` 和 `EasySpends-*.zip`。
2. 双击 DMG，在 Finder 里把 `EasySpends.app` 拖到「应用程序」。也可以解压 ZIP，再把解压出的 `EasySpends.app` 移到「应用程序」。
3. 从 Finder 的「应用程序」打开 EasySpends，进入「总览」。第一次打开新账本时可以看到初始账户和分类，流水为空。系统若提示访问钥匙串，请在本机核对请求后决定是否允许。 [首版验收记录](docs/first-release-acceptance.md#g08-macos-package--macos-安装包)

首版应用使用临时签名（ad hoc），DMG 未签名，应用未公证。两份包从本机临时目录启动验收通过，Gatekeeper 分发信任评估拒绝。对外分发需使用 Developer ID Application 证书签名、启用 Hardened Runtime、完成 Apple 公证并验证交付文件。 [Apple 公证文档](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution/)

## 第一次记账

1. 在左侧打开「账户管理」，点「新建账户」。例如填账户名称「日常现金」、账户类型「现金」、币种 `CNY`、期初余额 `100.00`，再点「创建账户」。期初余额是开始记账前这个账户已有的钱。
2. 打开「收支明细」，点「记一笔」。选择「支出」，金额填 `18.25`，分类选「餐饮」，账户选「日常现金」，日期选今天，备注可以填「午餐」。点「保存记录」。
3. 在「收支明细」能看到这笔支出。在「账户管理」检查「日常现金」，如果只做了以上操作，余额应为 `81.75`。

录错时，在「收支明细」点这笔手工记录的编辑按钮，修改金额、日期、账户、分类或备注，再点「保存更正」。更正会更新原记录。

需要自定义分类时打开「收支分类」。自己账户之间挪钱时，使用「账户管理 → 账户转账」。到「预算规划」可为支出分类设月度上限和提醒阈值，到「财务分析」可看净资产和账户占比。

## 导入和撤销账单

1. 准备导出的本地文件。支持通用 CSV、微信支付 CSV 和支付宝 CSV 文本（文件选择器接受 `.csv`、`.txt`）。通用 CSV 首行使用可识别的表头，至少包含日期和金额。建议显式写「收支类型」，例如下方的合成账单。可以把日期换成今天，方便在当月查看。

   ```csv
   日期,金额,收支类型,备注
   2026-11-27,7.65,支出,导入示例
   ```

2. 打开「自动化中心 → 账单导入」，选择「账单来源」「导入到账户」「默认支出分类」和「默认收入分类」。点「选择账单 CSV 文件」选文件。应用在本地读取文件，无需登录微信或支付宝。
3. 预览时核对账户、日期、金额、分类，以及「可导入」「重复跳过」「格式错误」计数。预览阶段账本没有写入。可点「取消预览」调整选项或改好文件后重选。确认后点「确认导入」，只有可导入的行会入账。如果写入失败，处理界面提示后可点「重试导入」。
4. 需要撤销时，在同一页的「导入历史」按文件名和批次号找到记录，点「撤销批次」，核对条数后点「确认撤销」。这会移除该批次仍在账本里的导入流水，余额和预算用量随之更新。历史会保留撤销记录，手工流水和其他批次保留，原文件可以重新导入。较早的批次可用「加载更早批次」查找。

沿用上面的「日常现金」示例，导入后余额应从 `81.75` 变为 `74.10`，撤销后回到 `81.75`。这些示例可在空白测试账本练习。

## 技术栈

| 层次   | 技术                                                 |
| ---- | -------------------------------------------------- |
| 桌面容器 | Electron                                           |
| 构建   | electron-vite、Vite、TypeScript                      |
| UI   | React、Lucide React、CSS                             |
| 本地数据 | SQLite、better-sqlite3-multiple-ciphers、WAL         |
| 安全边界 | contextIsolation、nodeIntegration=false、预加载 IPC API |
| 打包   | electron-builder，目标为 macOS DMG/ZIP                 |

## 开发命令

| 命令 | 用途 |
| --- | --- |
| `./start.sh` | 启动开发版，监听主进程和 preload 文件变化并生成 source map。 |
| `./build.sh` | 生成 macOS Release DMG 和 ZIP，输出到 `dist/`。 |
| `./install.sh` | 构建 Release，安装到 `/Applications/EasySpends.app`，打开应用，再清理项目构建产物。 |
| `./clean.sh` | 删除 `out/`、`dist/` 和项目根目录的 `.vite/`。 |

需要在 macOS 上安装 pnpm。开发和构建脚本会在依赖缺失时安装依赖。安装需要有 `/Applications` 的写入权限。清理会保留 `node_modules/`、项目源码和本机账本。

只跑类型检查用 `pnpm exec tsc --noEmit`，只生成生产代码用 `pnpm build`。

## 目录结构

```text
.
├── electron/
│   ├── main.ts                 # 窗口生命周期、后台调度和应用级 IPC
│   ├── preload.ts              # contextBridge 白名单 API
│   ├── ipc/                    # 财务功能 IPC 路由
│   ├── domain/                 # 业务校验与事务用例
│   ├── database/               # 连接、迁移、类型和 SQL 仓储
│   ├── security/               # 数据库密钥管理
│   └── services/               # 后台设置与加密备份
├── src/
│   ├── App.tsx                 # 应用状态、导航和页面切换
│   ├── features/               # 各功能页面及其弹窗
│   ├── format.ts               # 金额与日期展示格式
│   ├── main.tsx                # React 入口
│   └── styles.css              # macOS 优先视觉样式
├── electron.vite.config.ts
├── package.json
├── scripts/                    # 数据库、账户、流水、预算、自动化和安全冒烟测试
└── tsconfig.json
```

## 数据库分层

数据库访问已经从 `electron/main.ts` 中拆分出来。`connection.ts` 负责打开 SQLite、配置 WAL/外键/忙等待和关闭检查点；`migrations.ts` 负责建表、版本记录和旧版兼容；`repositories/` 封装 SQL 查询与持久化；`domain/` 负责校验与事务用例。财务功能 IPC 路由位于 `electron/ipc/`，`main.ts` 负责窗口生命周期、后台调度及应用级操作。React 页面位于 `src/features/`，`App.tsx` 负责组合页面和协调状态。

当前 IPC 契约支持 `accounts:list`、`accounts:create`、`accounts:update`、`accounts:archive`、`accounts:restore`、`accounts:delete`、`transfers:list`、`transfers:create`、`transfers:delete`、`ledger:list`、`cashflow:chart`、`assets:analytics`、`budgets:list`、`budgets:save`、`budgets:delete`、`recurring:list`、`recurring:save`、`recurring:delete`、`recurring:run-now`、`imports:preview`、`imports:run`、`imports:history`、`notifications:get-settings`、`notifications:update-settings` 和 `notifications:list`；同时保留 `dashboard:get`、分类 CRUD、交易 CRUD 和 `app:open-data-folder`。后台设置、安全状态和备份恢复接口包括 `background:get-settings`、`background:update-settings`、`security:get-status`、`backup:choose-path`、`backup:create`、`backup:choose-restore-path` 和 `backup:restore`。因此账户、转账、流水、资产分析、预算、周期记账、账单导入和通知都由主进程统一查询与校验。

目标版复式记账结构位于 `electron/database/schema-v2.sql`，本次重构暂不自动应用它；这样可以先稳定分层，再通过独立迁移把当前三表模型升级到 `ledgers + postings` 模型。

## 后续开发建议

退款、拆分交易、复式记账迁移、跨 Mac 密钥迁移、外部同步、通用字段映射和对外签名公证留待后续版本。下一阶段也可继续补充后台任务健康状态和更细粒度的异常规则。数据模型已经为 `Posting`、预算周期、汇率、附件和审计事件预留扩展方向。

## macOS 后台运行与数据安全

当前版本支持 macOS 登录启动、后台托盘常驻和单实例运行。登录启动开启后，应用可以隐藏窗口启动，由 Electron 主进程继续执行周期记账检查和本地通知；最小化或关闭窗口默认隐藏到菜单栏托盘，用户可以通过托盘菜单重新打开、立即执行到期规则、打开数据目录或完全退出应用。

在「设置 → 后台运行」勾选「最小化或关闭后保留托盘」和需要的「登录时自动启动」，再点「保存后台设置」。菜单栏里可用「打开 EasySpends」回到窗口，或用「立即执行到期记账」手动检查。点「退出 EasySpends」会停止后台检查，下次启动时会补跑已到期的启用规则。关闭保留托盘后，关闭最后一个窗口也会退出应用。

在「自动化中心 → 本地通知」可配置预算超支、大额支出和周期记账完成提醒。桌面通知由 macOS 管理，可在同页查看最近通知和桌面发送状态。

### 定期记账与补跑

在「自动化中心 → 定期记账」点「新增规则」，选择首次执行日期和此后每月的执行日。以本机日期为准，某月没有指定的那一天时就在月底执行。例如设为每月 31 日，2 月按 28 或 29 日记账，3 月回到 31 日。

应用启动及在托盘运行时每分钟检查一次。从规则保存的下次执行日期起，按原账期逐月补齐所有已到期月份，每条规则每个月最多入账一笔。暂停期间保留原日期，重新启用时会按该日期补跑。如需跳过暂停期间的月份，可先把下次执行日期设到希望恢复的账期。已处理的月份不能重新选作下次执行日期。

每条规则会显示最近的运行结果。写入失败时，该规则本次的流水与下次执行日期会一起回滚，其他规则照常运行。修复账户或分类后，点该规则的「重试」，也可以点「立即执行到期规则」重跑所有到期的已启用规则。开启周期记账通知后，每次有新增流水的执行会记录一条完成通知。macOS 桌面通知不可用时，仍可查看流水和运行结果。

### 数据加密与恢复

在左侧点「打开数据目录」可在 Finder 里找到实际目录，也可以在「设置 → 数据安全与备份」查看「数据库路径」。默认位于 macOS 用户的 `~/Library/Application Support/easyspends/` 下，数据库文件名为 `easyspends.db`。以设置页显示的实际路径为准。SQLite 使用 WAL 模式，备份请用应用内的「一键备份」。

SQLite 已切换为 `better-sqlite3-multiple-ciphers`。应用首次启动时通过 Electron `safeStorage` 创建并保护随机数据库密钥；在 macOS 上，safeStorage 使用 Keychain 保护该密钥。数据库文件使用透明加密，现有旧版明文数据库会在首次启动时自动加密，迁移前会保留一份可独立打开的明文保护副本 `easyspends-pre-upgrade-*.db`，请按原账本的敏感程度保管。

应用设置页面提供安全状态、一键备份和恢复备份。备份文件使用 `.esb` 格式，在加密 SQLite 文件基础上使用 AES-256-GCM 再次封装；恢复前会校验备份格式、认证标签、数据库密钥和迁移记录，并检查 SQLite 完整性与外键关系。恢复时会保留 `easyspends-pre-restore-*.db` 保护副本。当前数据库密钥由本机 Keychain 保护，同一 Mac 上使用原有本地密钥文件即可恢复；跨 Mac 恢复需要后续增加用户口令派生密钥或显式安全密钥导出流程。

1. 打开「设置 → 数据安全与备份」，点「一键备份」。在系统保存窗口选择位置，文件扩展名用 `.esb`。看到「加密备份已保存」后，在选定的目录检查文件。
2. 恢复会替换当前账本。若需要保留备份日期后新增的内容，先把当前账本另存一份 `.esb`。在原 Mac 和原 macOS 用户下打开「设置 → 数据安全与备份」，点「恢复备份」，选择旧的 `.esb`，然后点「恢复并重启数据层」。
3. 看到「备份恢复成功，数据层已重新加载」后，到「账户管理」和「收支明细」核对余额及流水。数据目录里会留有恢复前的加密保护副本。

同机恢复还要求数据目录中的原密钥文件 `.database-key` 和对应的 macOS 钥匙串可用。请保留原数据目录和钥匙串。仅有 `.esb` 无法在密钥丢失后恢复，也无法用于跨 Mac 迁移。

加密安全回归测试：

```bash
pnpm test:security
```

## 产品演示文档

- [完整演讲讲稿和逐页幻灯片排版建议](docs/product-architecture-speaker-notes.md)
- [原始产品与架构演示大纲](docs/product-architecture-presentation-outline.md)
