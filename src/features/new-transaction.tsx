import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowDownRight, ArrowUpRight, CheckCircle2, X } from 'lucide-react'
import type { Account, Category, LedgerTransaction, TransactionType } from '../../electron/preload'

interface TransactionModalProps {
  transaction?: LedgerTransaction
  categories: Category[]
  accounts: Account[]
  onClose: () => void
  onSaved: () => Promise<void>
}

export function TransactionModal({ transaction, categories, accounts, onClose, onSaved }: TransactionModalProps) {
  const [type, setType] = useState<TransactionType>(transaction?.entry_type ?? 'expense')
  const availableAccounts = accounts.filter((account) => !account.is_archived || account.id === transaction?.account_id)
  const availableCategories = categories.filter((category) =>
    category.type === type && (!category.is_archived || category.id === transaction?.category_id))
  const [amount, setAmount] = useState(transaction ? (transaction.amount_cents / 100).toFixed(2) : '')
  const [accountId, setAccountId] = useState(String(transaction?.account_id ?? availableAccounts[0]?.id ?? ''))
  const [categoryId, setCategoryId] = useState(String(transaction?.category_id ?? availableCategories[0]?.id ?? ''))
  const [occurredAt, setOccurredAt] = useState(transaction?.occurred_at ?? new Date().toLocaleDateString('sv-SE'))
  const [note, setNote] = useState(transaction?.note ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const selectedAccountId = availableAccounts.find((account) => String(account.id) === accountId)?.id ?? availableAccounts[0]?.id
  const selectedCategoryId = availableCategories.find((category) => String(category.id) === categoryId)?.id ?? availableCategories[0]?.id

  useEffect(() => {
    setAccountId(String(selectedAccountId ?? ''))
    setCategoryId(String(selectedCategoryId ?? ''))
  }, [selectedAccountId, selectedCategoryId])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    const numericAmount = Number(amount)
    if (!/^(?:\d+\.?\d*|\.\d+)$/.test(amount.trim()) || !Number.isFinite(numericAmount) || numericAmount <= 0) {
      setError('请输入大于 0 的金额')
      return
    }
    if (!selectedAccountId || !selectedCategoryId) {
      setError('请选择账户和分类')
      return
    }
    setSaving(true)
    setError('')
    try {
      const values = { amount: numericAmount, accountId: selectedAccountId, categoryId: selectedCategoryId, occurredAt, note }
      if (transaction) await window.easySpends.updateTransaction(transaction.id, values)
      else await window.easySpends.createTransaction({ type, ...values })
      await onSaved()
    } catch (submissionError) {
      setError(submissionError instanceof Error ? submissionError.message : '保存失败，请稍后重试')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (!saving && event.target === event.currentTarget) onClose() }}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="transaction-dialog-title">
        <div className="modal-header">
          <div>
            {transaction ? null : <span className="card-kicker">NEW TRANSACTION</span>}
            <h2 id="transaction-dialog-title">{transaction ? (type === 'income' ? '编辑收入' : '编辑支出') : '记录一笔收支'}</h2>
            {transaction ? null : <p>所有数据只保存到你的本地数据库。</p>}
          </div>
          <button type="button" className="icon-button" aria-label="关闭" onClick={onClose} disabled={saving}><X size={19} /></button>
        </div>
        <form onSubmit={submit}>
          {transaction ? null : (
            <div className="type-toggle">
              <button type="button" className={type === 'expense' ? 'active expense-tab' : ''} onClick={() => setType('expense')} disabled={saving}><ArrowDownRight size={16} />支出</button>
              <button type="button" className={type === 'income' ? 'active income-tab' : ''} onClick={() => setType('income')} disabled={saving}><ArrowUpRight size={16} />收入</button>
            </div>
          )}
          <label className={`amount-field${transaction ? ' edit-transaction-amount' : ''}`}>
            <span>金额</span>
            <div><b>¥</b><input autoFocus inputMode="decimal" placeholder="0.00" value={amount} onChange={(event) => setAmount(event.target.value)} disabled={saving} /></div>
          </label>
          <div className="form-grid">
            <label>
              <span>分类</span>
              <select value={selectedCategoryId ?? ''} onChange={(event) => setCategoryId(event.target.value)} disabled={saving}>
                {availableCategories.map((category) => <option value={category.id} key={category.id}>{category.name}{category.is_archived ? '（已归档）' : ''}</option>)}
              </select>
            </label>
            <label>
              <span>账户</span>
              <select value={selectedAccountId ?? ''} onChange={(event) => setAccountId(event.target.value)} disabled={saving}>
                {availableAccounts.map((account) => <option value={account.id} key={account.id}>{account.name}{account.is_archived ? '（已归档）' : ''}</option>)}
              </select>
            </label>
          </div>
          <div className="form-grid">
            <label><span>日期</span><input type="date" value={occurredAt} onChange={(event) => setOccurredAt(event.target.value)} disabled={saving} required={Boolean(transaction)} /></label>
            <label><span>备注</span><input placeholder="例如：午餐、房租、工资" value={note} onChange={(event) => setNote(event.target.value)} disabled={saving} /></label>
          </div>
          {error ? <div className="form-error" role="alert">{error}</div> : null}
          <div className="modal-footer">
            <button type="button" className="secondary-button" onClick={onClose} disabled={saving}>取消</button>
            <button className="primary-button" disabled={saving}>{saving ? '保存中…' : transaction ? '保存更正' : '保存记录'} <CheckCircle2 size={17} /></button>
          </div>
        </form>
      </div>
    </div>
  )
}
