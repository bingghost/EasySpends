import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Bell, CheckCircle2, FileText, Pencil, Play, Plus, Repeat2, ShieldCheck, Upload, Trash2, X } from 'lucide-react'
import type { Account, Category, DesktopNotificationStatus, ImportBatch, ImportPreview, ImportSource, ImportTransactionsInput, NotificationEvent, NotificationSettings, RecurringRule, TransactionType } from '../../electron/preload'
import { formatMoney } from '../format'

export function AutomationView({
  rules, recurringCheckError, importHistory, notificationEvents, notificationSettings, accounts, categories,
  onRecurringSaved, onRecurringDelete, onRunRecurring, onImportChanged, onNotificationSettingsSaved
}: {
  rules: RecurringRule[]
  recurringCheckError: string
  importHistory: ImportBatch[]
  notificationEvents: NotificationEvent[]
  notificationSettings: NotificationSettings | null
  accounts: Account[]
  categories: Category[]
  onRecurringSaved: () => void
  onRecurringDelete: (id: number) => void
  onRunRecurring: (id?: number) => Promise<number>
  onImportChanged: () => Promise<void>
  onNotificationSettingsSaved: (settings: NotificationSettings) => void
}) {
  const [tab, setTab] = useState<'recurring' | 'import' | 'notifications'>('recurring')
  const [ruleEditor, setRuleEditor] = useState<RecurringRule | null | undefined>(undefined)
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState('')
  const [runCount, setRunCount] = useState<number | null>(null)

  const run = async (id?: number) => {
    setRunning(true)
    setRunError('')
    setRunCount(null)
    try {
      setRunCount(await onRunRecurring(id))
    } catch (error) {
      setRunError(error instanceof Error ? error.message : '执行周期记账失败')
    } finally {
      setRunning(false)
    }
  }

  return <div className="full-panel automation-page">
    <div className="list-toolbar"><div><span className="card-kicker">AUTOMATION HUB</span><h2>自动化中心</h2><p>让固定账单自动入账，导入第三方账单，并在关键财务事件发生时提醒你。</p></div><div className="local-status"><ShieldCheck size={15} />仅处理本地数据</div></div>
    <div className="automation-tabs">
      <button className={tab === 'recurring' ? 'active' : ''} onClick={() => setTab('recurring')}><Repeat2 size={15} />定期记账</button>
      <button className={tab === 'import' ? 'active' : ''} onClick={() => setTab('import')}><Upload size={15} />账单导入</button>
      <button className={tab === 'notifications' ? 'active' : ''} onClick={() => setTab('notifications')}><Bell size={15} />本地通知</button>
    </div>
    {tab === 'recurring' ? <section className="automation-section">
      <div className="automation-section-heading">
        <div><h3>定期自动记账</h3><p>启动和后台每分钟检查。短月按月底执行，错过的月份按原日期逐月补记。</p></div>
        <div className="automation-heading-actions">
          <button className="secondary-button" disabled={running} onClick={() => void run()}><Play size={15} />立即执行到期规则</button>
          <button className="primary-button" onClick={() => setRuleEditor(null)}><Plus size={17} />新增规则</button>
        </div>
      </div>
      {runError || recurringCheckError ? <p className="form-error" role="alert">{runError || recurringCheckError}</p> : null}
      {runCount !== null ? <p role="status">本次新增 {runCount} 笔流水</p> : null}
      {rules.length > 0 ? <div className="automation-rule-list">
        {rules.map((rule) => <div className={`automation-rule-row ${rule.is_enabled ? '' : 'disabled'}`} key={rule.id}>
          <div className={`automation-rule-icon ${rule.type}`}><Repeat2 size={17} /></div>
          <div className="automation-rule-main">
            <div className="automation-rule-title"><strong>{rule.name}</strong><span>{rule.is_enabled ? '启用中' : '已暂停'}</span></div>
            <p>{rule.type === 'income' ? '收入' : '支出'} · {rule.category_name} · {rule.account_name} · 每月 {rule.day_of_month} 日</p>
            <small>下次执行 {rule.next_run_on}</small>
            {rule.last_run_error ?
              <div className="form-error">最近运行失败 · {formatRunTime(rule.last_failure_at)} · {rule.last_run_error}</div> :
              <small>{rule.last_run_at ? `最近运行成功 · ${formatRunTime(rule.last_run_at)}` : '尚未运行'}</small>}
          </div>
          <strong className={`automation-rule-amount ${rule.type}`}>{rule.type === 'income' ? '+' : '-'}{formatMoney(rule.amount_cents)}</strong>
          {rule.is_enabled && rule.last_run_error ? <button className="secondary-button" disabled={running} onClick={() => void run(rule.id)}>重试</button> : null}
          <button className="row-action" title="编辑规则" onClick={() => setRuleEditor(rule)}><Pencil size={15} /></button>
          <button className="row-action delete-action" title="删除规则" onClick={() => onRecurringDelete(rule.id)}><Trash2 size={15} /></button>
        </div>)}
      </div> : <div className="automation-empty"><Repeat2 size={22} /><strong>还没有定期记账规则</strong><span>适合添加房租、工资、订阅和固定还款。</span><button className="ghost-button" onClick={() => setRuleEditor(null)}>新增第一条规则 <Plus size={15} /></button></div>}
    </section> : tab === 'import' ? <ImportPanel accounts={accounts} categories={categories} importHistory={importHistory} onChanged={onImportChanged} /> : <NotificationPanel settings={notificationSettings} events={notificationEvents} onSaved={onNotificationSettingsSaved} />}
    {ruleEditor !== undefined ? <RecurringRuleModal rule={ruleEditor ?? undefined} accounts={accounts} categories={categories} onClose={() => setRuleEditor(undefined)} onSaved={() => { setRuleEditor(undefined); onRecurringSaved() }} /> : null}
  </div>
}

function formatRunTime(value: string | null) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : ''
}

function RecurringRuleModal({ rule, accounts, categories, onClose, onSaved }: { rule?: RecurringRule; accounts: Account[]; categories: Category[]; onClose: () => void; onSaved: () => void }) {
  const activeAccounts = accounts.filter((account) => account.is_archived === 0)
  const activeCategories = categories.filter((category) => category.is_archived === 0)
  const today = new Date().toLocaleDateString('sv-SE')
  const [name, setName] = useState(rule?.name ?? '')
  const [type, setType] = useState<TransactionType>(rule?.type ?? 'expense')
  const [amount, setAmount] = useState(rule ? String(rule.amount_cents / 100) : '')
  const [accountId, setAccountId] = useState(String(rule?.account_id ?? activeAccounts[0]?.id ?? ''))
  const [categoryId, setCategoryId] = useState(String(rule?.category_id ?? activeCategories.find((category) => category.type === 'expense')?.id ?? ''))
  const [dayOfMonth, setDayOfMonth] = useState(String(rule?.day_of_month ?? 1))
  const [nextRunOn, setNextRunOn] = useState(rule?.next_run_on ?? today)
  const [note, setNote] = useState(rule?.note ?? '')
  const [enabled, setEnabled] = useState(rule?.is_enabled !== 0)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const matchingCategories = activeCategories.filter((category) => category.type === type)
  useEffect(() => { if (!matchingCategories.some((category) => String(category.id) === categoryId)) setCategoryId(String(matchingCategories[0]?.id ?? '')) }, [type])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true); setError('')
    try {
      await window.easySpends.saveRecurringRule({ id: rule?.id, name, type, amount: Number(amount), accountId: Number(accountId), categoryId: Number(categoryId), dayOfMonth: Number(dayOfMonth), nextRunOn, note, isEnabled: enabled })
      onSaved()
    } catch (submissionError) { setError(submissionError instanceof Error ? submissionError.message : '保存周期规则失败') } finally { setSaving(false) }
  }
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><div className="modal-card automation-modal"><div className="modal-header"><div><span className="card-kicker">RECURRING ENTRY</span><h2>{rule ? '编辑周期记账' : '新增周期记账'}</h2><p>到期后自动生成一笔普通收入或支出流水。</p></div><button className="icon-button" onClick={onClose}><X size={19} /></button></div><form onSubmit={submit}><div className="form-grid"><label><span>规则名称</span><input autoFocus placeholder="例如：每月房租" value={name} onChange={(event) => setName(event.target.value)} /></label><label><span>类型</span><select value={type} onChange={(event) => setType(event.target.value as TransactionType)}><option value="expense">支出</option><option value="income">收入</option></select></label></div><div className="form-grid"><label className="amount-field"><span>金额</span><div><b>¥</b><input inputMode="decimal" placeholder="例如 2500" value={amount} onChange={(event) => setAmount(event.target.value.replace(/[^0-9.]/g, ''))} /></div></label><label><span>账户</span><select value={accountId} onChange={(event) => setAccountId(event.target.value)}>{activeAccounts.map((account) => <option value={account.id} key={account.id}>{account.name}</option>)}</select></label></div><div className="form-grid"><label><span>{type === 'expense' ? '支出分类' : '收入分类'}</span><select value={categoryId} onChange={(event) => setCategoryId(event.target.value)}>{matchingCategories.map((category) => <option value={category.id} key={category.id}>{category.name}</option>)}</select></label><label><span>每月执行日</span><input type="number" min="1" max="31" value={dayOfMonth} onChange={(event) => setDayOfMonth(event.target.value)} /></label></div><div className="form-grid"><label><span>下次执行日期</span><input type="date" value={nextRunOn} onChange={(event) => setNextRunOn(event.target.value)} /></label><label><span>状态</span><select value={enabled ? 'enabled' : 'disabled'} onChange={(event) => setEnabled(event.target.value === 'enabled')}><option value="enabled">启用</option><option value="disabled">暂停</option></select></label></div><label><span>备注</span><input maxLength={500} placeholder="例如：房东/订阅服务名称" value={note} onChange={(event) => setNote(event.target.value)} /></label>{error ? <div className="form-error">{error}</div> : null}<div className="modal-footer"><button type="button" className="secondary-button" onClick={onClose}>取消</button><button className="primary-button" disabled={saving}>{saving ? '保存中…' : '保存规则'} <CheckCircle2 size={17} /></button></div></form></div></div>
}

const importSourceLabels: Record<ImportSource, string> = {
  csv: '通用 CSV', wechat: '微信账单', alipay: '支付宝账单', other: '其他账单'
}

function ImportPanel({ accounts, categories, importHistory, onChanged }: {
  accounts: Account[]
  categories: Category[]
  importHistory: ImportBatch[]
  onChanged: () => Promise<void>
}) {
  const activeAccounts = accounts.filter((account) => account.is_archived === 0)
  const expenses = categories.filter((category) => category.type === 'expense' && category.is_archived === 0)
  const incomes = categories.filter((category) => category.type === 'income' && category.is_archived === 0)
  const [source, setSource] = useState<ImportSource>('csv')
  const [accountId, setAccountId] = useState(String(activeAccounts[0]?.id ?? ''))
  const [incomeCategoryId, setIncomeCategoryId] = useState(String(incomes[0]?.id ?? ''))
  const [expenseCategoryId, setExpenseCategoryId] = useState(String(expenses[0]?.id ?? ''))
  const [draft, setDraft] = useState<{ input: ImportTransactionsInput; preview: ImportPreview } | null>(null)
  const [target, setTarget] = useState<ImportBatch | null>(null)
  const [error, setError] = useState('')
  const [revokeError, setRevokeError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [olderBatches, setOlderBatches] = useState<ImportBatch[]>([])
  const [historyEnd, setHistoryEnd] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const batches = [...importHistory, ...olderBatches.filter((batch) => batch.id < (importHistory.at(-1)?.id ?? Infinity))]

  const loadOlderBatches = async () => {
    const beforeId = batches.at(-1)?.id
    if (!beforeId || busy) return
    setBusy(true)
    setHistoryError('')
    try {
      const older = await window.easySpends.getImportHistory(20, beforeId)
      setOlderBatches([...batches, ...older])
      setHistoryEnd(older.length < 20)
    } catch (failure) {
      setHistoryError(failure instanceof Error ? failure.message : '无法加载导入历史')
    } finally {
      setBusy(false)
    }
  }

  const resetPreview = () => {
    setDraft(null)
    setError('')
    setNotice('')
  }

  const chooseFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    event.target.value = ''
    resetPreview()
    setBusy(true)
    try {
      const bytes = await file.arrayBuffer()
      let content: string
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        content = new TextDecoder('gb18030', { fatal: true }).decode(bytes)
      }
      const input = {
        source, fileName: file.name, content, accountId: Number(accountId),
        defaultIncomeCategoryId: Number(incomeCategoryId), defaultExpenseCategoryId: Number(expenseCategoryId)
      }
      setDraft({ input, preview: await window.easySpends.previewImport(input) })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法解析账单文件')
    } finally {
      setBusy(false)
    }
  }

  const runImport = async () => {
    if (!draft || busy) return
    setBusy(true)
    setError('')
    try {
      const { batch } = await window.easySpends.importTransactions(draft.input)
      setDraft(null)
      setNotice(`导入完成：入账 ${batch.imported_count} 条，跳过 ${batch.skipped_count} 条。`)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '导入账单失败')
    } finally {
      if (olderBatches.length) setOlderBatches(batches)
      await onChanged()
      setBusy(false)
    }
  }

  const confirmRevoke = async () => {
    if (!target || busy) return
    setBusy(true)
    setRevokeError('')
    try {
      const batch = await window.easySpends.revokeImportBatch(target.id, target.live_count)
      setOlderBatches((items) => items.map((item) => item.id === batch.id ? batch : item))
      resetPreview()
      setTarget(null)
      setNotice(`已撤销批次 #${batch.id}，移除 ${batch.revoked_count} 条流水。`)
    } catch (failure) {
      setRevokeError(failure instanceof Error ? failure.message : '撤销导入失败')
    } finally {
      await onChanged()
      setBusy(false)
    }
  }

  const preview = draft?.preview
  return <section className="automation-section">
    <div className="automation-section-heading"><div>
      <h3>账单导入</h3><p>支持通用 CSV、微信支付和支付宝导出的 CSV 文本。</p>
    </div></div>
    <div className="import-controls">
      <label><span>账单来源</span><select disabled={busy} value={source} onChange={(event) => { setSource(event.target.value as ImportSource); resetPreview() }}>
        {(['csv', 'wechat', 'alipay'] as const).map((key) => <option key={key} value={key}>{importSourceLabels[key]}</option>)}
      </select></label>
      <label><span>导入到账户</span><select disabled={busy} value={accountId} onChange={(event) => { setAccountId(event.target.value); resetPreview() }}>
        {activeAccounts.map((account) => <option value={account.id} key={account.id}>{account.name}</option>)}
      </select></label>
      <label><span>默认支出分类</span><select disabled={busy} value={expenseCategoryId} onChange={(event) => { setExpenseCategoryId(event.target.value); resetPreview() }}>
        {expenses.map((category) => <option value={category.id} key={category.id}>{category.name}</option>)}
      </select></label>
      <label><span>默认收入分类</span><select disabled={busy} value={incomeCategoryId} onChange={(event) => { setIncomeCategoryId(event.target.value); resetPreview() }}>
        {incomes.map((category) => <option value={category.id} key={category.id}>{category.name}</option>)}
      </select></label>
    </div>
    <label className="file-drop">
      <Upload size={21} /><strong>{draft?.input.fileName || '选择账单 CSV 文件'}</strong>
      <input type="file" accept=".csv,.txt" disabled={busy} onChange={(event) => void chooseFile(event)} />
    </label>
    {error && <div className="form-error" role="alert">{error}</div>}
    {notice && <p role="status">{notice}</p>}
    {preview && <>
      <div className="import-summary">
        <span>可导入 <strong>{preview.valid_count}</strong></span>
        <span>重复跳过 <strong>{preview.duplicate_count}</strong></span>
        <span>格式错误 <strong>{preview.invalid_count}</strong></span>
        <button className="secondary-button" disabled={busy} onClick={resetPreview}>取消预览</button>
        <button className="primary-button" disabled={busy || preview.valid_count === 0} onClick={() => void runImport()}>
          <Upload size={15} />{busy ? '处理中…' : error ? '重试导入' : '确认导入'}
        </button>
      </div>
      <div className="import-preview-table" tabIndex={0} aria-label="账单预览">
        <div className="import-preview-head"><span>日期</span><span>类型</span><span>金额</span><span>分类 / 备注</span><span>状态</span></div>
        {preview.rows.map((row) => <div className="import-preview-row" key={row.row_number}>
          <span>{row.occurred_at || '—'}</span>
          <span>{row.type === 'income' ? '收入' : '支出'}</span>
          <span>{formatMoney(row.amount_cents)}</span>
          <span>{[row.category_name, row.note].filter(Boolean).join(' · ')}</span>
          <span className={`import-status ${row.status}`}>{row.status === 'ready' ? '待导入' : row.status === 'duplicate' ? '重复' : row.error_message}</span>
        </div>)}
      </div>
    </>}
    <div className="import-history">
      <div className="automation-subheading"><h4>导入历史</h4>
        {importHistory.length >= 20 && !historyEnd && <button className="secondary-button" disabled={busy} onClick={() => void loadOlderBatches()}>加载更早批次</button>}
      </div>
      {historyError && <div className="form-error" role="alert">{historyError}</div>}
      {batches.length ? batches.map((batch) => <div className="import-history-row" key={batch.id}>
        <FileText size={15} /><span title={batch.file_name}>{batch.file_name}</span>
        <small>#{batch.id} · {importSourceLabels[batch.source]} · {batch.created_at.slice(0, 16)}</small>
        <strong>{batch.imported_count}/{batch.row_count} 条</strong>
        {batch.status === 'failed' && <small title={batch.error_message}>导入失败</small>}
        {batch.status === 'processing' && <small>处理中</small>}
        {batch.status === 'revoked' && <small>已撤销 {batch.revoked_count} 条 · {batch.revoked_at?.slice(0, 16)}</small>}
        {batch.status === 'completed' && batch.live_count > 0 && <button className="secondary-button" disabled={busy}
          onClick={() => { setTarget(batch); setRevokeError('') }}>撤销批次</button>}
      </div>) : <div className="category-empty">暂无导入记录</div>}
    </div>
    {target && <div className="modal-backdrop"><div className="modal-card automation-modal" role="dialog" aria-modal="true" aria-labelledby="revoke-import-title">
      <div className="modal-header"><div>
        <h2 id="revoke-import-title">撤销账单导入</h2>
        <p>批次 #{target.id} · {importSourceLabels[target.source]} · {target.file_name}</p>
      </div></div>
      <p>将删除此批次导入的 {target.live_count} 条流水，并更新账户余额和预算用量。批次历史会保留，原账单可以重新导入。</p>
      {revokeError && <div className="form-error" role="alert">{revokeError}</div>}
      <div className="modal-footer">
        <button autoFocus className="secondary-button" disabled={busy} onClick={() => setTarget(null)}>取消</button>
        <button className="primary-button" disabled={busy} onClick={() => void confirmRevoke()}>{busy ? '处理中…' : '确认撤销'}</button>
      </div>
    </div></div>}
  </section>
}

function NotificationPanel({ settings, events, onSaved }: { settings: NotificationSettings | null; events: NotificationEvent[]; onSaved: (settings: NotificationSettings) => void }) {
  const [desktopStatus, setDesktopStatus] = useState<DesktopNotificationStatus>()
  const [budgetEnabled, setBudgetEnabled] = useState(settings?.budget_enabled === 1)
  const [anomalyEnabled, setAnomalyEnabled] = useState(settings?.anomaly_enabled === 1)
  const [recurringEnabled, setRecurringEnabled] = useState(settings?.recurring_enabled === 1)
  const [amount, setAmount] = useState(settings ? String(settings.anomaly_amount_cents / 100) : '5000')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { if (settings) { setBudgetEnabled(settings.budget_enabled === 1); setAnomalyEnabled(settings.anomaly_enabled === 1); setRecurringEnabled(settings.recurring_enabled === 1); setAmount(String(settings.anomaly_amount_cents / 100)) } }, [settings])
  useEffect(() => {
    let receivedUpdate = false
    const unsubscribe = window.easySpends.onDesktopNotificationStatusChanged((status) => {
      receivedUpdate = true
      setDesktopStatus(status)
    })
    window.easySpends.getDesktopNotificationStatus().then((status) => {
      if (!receivedUpdate) setDesktopStatus(status)
    }).catch(() => {
      if (!receivedUpdate) setError('无法读取桌面通知状态')
    })
    return () => {
      receivedUpdate = true
      unsubscribe()
    }
  }, [])
  const statusText = desktopStatus?.state === 'failed'
    ? `桌面通知发送失败。请检查 macOS「系统设置 → 通知」。${desktopStatus.reason || ''}`
    : {
        idle: '本次运行尚未发送桌面通知。',
        pending: '正在等待系统接收桌面通知。',
        accepted: '系统已接收最近的桌面通知，显示方式由 macOS 通知设置决定。',
        unsupported: '当前系统环境不支持桌面通知，事件仍会保留在下方。'
      }[desktopStatus?.state ?? 'idle']
  const save = async () => { setSaving(true); setError(''); try { const next = await window.easySpends.updateNotificationSettings({ budgetEnabled, anomalyEnabled, recurringEnabled, anomalyAmount: Number(amount) }); onSaved(next) } catch (saveError) { setError(saveError instanceof Error ? saveError.message : '保存通知设置失败') } finally { setSaving(false) } }
  return <section className="automation-section"><div className="automation-section-heading"><div><span className="card-kicker">MACOS NOTIFICATIONS</span><h3>本地桌面通知</h3><p>通知在本机生成，不上传财务数据；首次显示时由 macOS 管理通知权限。</p></div><Bell size={20} className="panel-muted-icon" /></div><div className="notification-settings"><label className="setting-toggle"><span><strong>预算超支提醒</strong><small>达到预算提醒线或超过上限时通知</small></span><input type="checkbox" checked={budgetEnabled} onChange={(event) => setBudgetEnabled(event.target.checked)} /></label><label className="setting-toggle"><span><strong>大额支出异常</strong><small>单笔支出达到阈值时通知</small></span><input type="checkbox" checked={anomalyEnabled} onChange={(event) => setAnomalyEnabled(event.target.checked)} /></label><label className="setting-toggle"><span><strong>周期记账完成</strong><small>自动生成周期流水后通知</small></span><input type="checkbox" checked={recurringEnabled} onChange={(event) => setRecurringEnabled(event.target.checked)} /></label><label className="notification-threshold"><span>大额支出阈值</span><div><b>¥</b><input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value.replace(/[^0-9.]/g, ''))} /></div></label><button className="primary-button" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存通知设置'} <CheckCircle2 size={16} /></button>{error ? <div className="form-error">{error}</div> : null}</div><p className="desktop-notification-status" role="status">{statusText}</p><div className="notification-history"><div className="automation-subheading"><h4>最近通知</h4><span>相同事件会自动去重</span></div>{events.length > 0 ? events.slice(0, 8).map((event) => <div className="notification-history-row" key={event.id}><div className={`notification-event-icon ${event.event_type}`}><Bell size={14} /></div><div><strong>{event.title}</strong><span>{event.body}</span></div><small>{event.created_at.slice(0, 16)}</small></div>) : <div className="category-empty">暂无通知事件</div>}</div></section>
}
