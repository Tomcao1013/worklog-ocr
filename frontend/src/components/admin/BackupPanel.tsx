import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { translateError } from '../../api/client'
import { systemApi } from '../../api/endpoints'
import type { BackupStatusOut } from '../../api/types'
import { formatDateTimeFull, formatFileSize } from '../../utils/format'
import { Button } from '../ui/Button'
import { useToast } from '../ui/Toast'

interface BackupPanelProps {
  reminderOnly?: boolean
  intervalVersion?: number
  onBackupSuccess?: () => void
}

export function BackupPanel({ reminderOnly, intervalVersion, onBackupSuccess }: BackupPanelProps) {
  const { showToast } = useToast()
  const [status, setStatus] = useState<BackupStatusOut>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [receipt, setReceipt] = useState('')
  const [backupError, setBackupError] = useState('')
  const refresh = () => setAttempt(n => n + 1)

  useEffect(() => {
    let active = true
    setStatus(undefined)
    setError('')
    systemApi.getBackupStatus().then(value => {
      if (active) setStatus(value)
    }).catch(err => {
      if (active) setError(translateError(err))
    })
    return () => { active = false }
  }, [attempt, intervalVersion])

  async function backup() {
    setBusy(true)
    setReceipt('')
    setBackupError('')
    try {
      const result = await systemApi.hotBackup()
      const message = `数据库已备份：${result.filename}（${formatFileSize(result.size_bytes)}）`
      if (reminderOnly) showToast(message, 'success')
      else setReceipt(message)
    } catch (err) {
      setBackupError(`数据库备份未能确认成功：${translateError(err)}`)
      return
    } finally {
      setBusy(false)
    }
    setStatus(undefined)
    refresh()
    onBackupSuccess?.()
  }

  const retry = error && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-slate-700">
    无法读取数据库备份状态：{error}
    <Button type="button" variant="outline" onClick={refresh}>重试</Button>
  </div>
  const action = <Button type="button" variant="outline" loading={busy} disabled={!status && !error} onClick={backup}>
    {busy ? '正在备份数据库…' : '立即备份数据库'}
  </Button>
  const failure = backupError && <p role="alert" className="text-wl-danger">{backupError}</p>

  if (reminderOnly) {
    if (retry) return <div className="mb-3">{retry}</div>
    if (!status?.due) return null
    const reason = !status.last_backup_at ? '尚未备份数据库'
      : status.days_since_last_backup != null && status.days_since_last_backup > status.backup_interval_days
        ? `已超过 ${status.backup_interval_days} 天未备份数据库`
        : `已 ${status.backup_interval_days} 天未备份数据库`
    return <aside className="mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900">
      <p className="mr-auto">{reason}。在线备份不含原图。</p>
      {action}
      <Link className="text-blue-700 underline" to="/admin/settings#backup">调整备份周期</Link>
      {failure}
    </aside>
  }

  return <div className="space-y-3 border-t border-slate-200 px-5 py-4 text-sm text-slate-700">
    {retry || (status ? <div className="flex flex-wrap gap-x-6 gap-y-1 tabular-nums">
      <span>{status.last_backup_at ? `最近数据库备份：${formatDateTimeFull(status.last_backup_at)}` : '尚未执行过数据库备份'}
        {status.last_backup_at && status.days_since_last_backup != null && `（距今 ${status.days_since_last_backup} 天）`}</span>
      <span>当前提醒周期：{status.backup_interval_days} 天</span>
    </div> : <p role="status">正在读取数据库备份状态…</p>)}
    <div className="flex flex-wrap items-center gap-3">{action}<span>立即执行，不会保存本页的配置修改。</span></div>
    {receipt && <p role="status" className="break-all text-emerald-700">{receipt}</p>}
    {failure}
    <p className="leading-6">在线备份仅包含数据库，不包含原图和外层配置文件；完整备份请到部署电脑双击桌面「备份全部数据.bat」。</p>
  </div>
}
