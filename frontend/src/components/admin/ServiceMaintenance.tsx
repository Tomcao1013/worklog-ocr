import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, translateError } from '../../api/client'
import { systemApi } from '../../api/endpoints'
import type { ShutdownCheckStatus } from '../../api/types'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'

export interface ServiceMaintenanceProps {
  className?: string
}

const localOnly = '请在部署这台服务的电脑本机执行暂停新上传或安全停服'

function Activity({ check }: { check: ShutdownCheckStatus }) {
  const colleagues = check.active_users.map(user => `${user.display_name}（${user.role === 'admin' ? '管理员' : '财务'}）`)
  return <div className="space-y-2 leading-6">
    <p className="break-words">活跃同事：{colleagues.join('、') || '暂无其他同事在线'}</p>
    <div className="flex flex-wrap gap-x-6 gap-y-1 tabular-nums">
      <span>正在识别：{check.active_ocr_count} 张图片</span>
      <span>正在保存：{check.in_flight_requests} 个请求</span>
    </div>
    {check.draining && <p role="status" className="rounded-md bg-amber-50 px-3 py-2 font-medium text-wl-warning">
      已暂停新上传，关闭本页面或浏览器不会自动恢复，同事正在编辑的内容仍可正常保存。
    </p>}
  </div>
}

export function ServiceMaintenance({ className = '' }: ServiceMaintenanceProps) {
  const [check, setCheck] = useState<ShutdownCheckStatus>()
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState<'drain' | 'shutdown' | 'stopping' | null>(null)
  const sequence = useRef(0)

  const refresh = useCallback(async () => {
    const id = ++sequence.current
    setChecking(true)
    try {
      const latest = await systemApi.getShutdownCheck()
      if (id !== sequence.current) return
      setCheck(latest)
      setError('')
      if (latest.is_localhost_request !== true) setConfirm(false)
      return latest
    } catch (err) {
      if (id === sequence.current) setError(translateError(err))
    } finally {
      if (id === sequence.current) setChecking(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    // Invalidate pending checks, including the final check before shutdown.
    return () => { sequence.current++ }
  }, [refresh])

  useEffect(() => {
    if (busy || checking || (!confirm && !check?.draining)) return
    const timer = window.setInterval(refresh, 3000)
    return () => window.clearInterval(timer)
  }, [busy, checking, confirm, check?.draining, refresh])

  const local = check?.is_localhost_request === true
  const disabled = !!busy || checking
  const canConfirm = local && confirm && !disabled && !error && check?.can_shutdown_safely === true

  async function toggleUploads() {
    if (!check || !local || disabled || (error && !check.draining)) return
    const id = ++sequence.current
    setBusy('drain')
    setActionError('')
    try {
      const { draining } = await systemApi.setDrain(!check.draining)
      if (id === sequence.current) setCheck({ ...check, draining })
    } catch (err) {
      setActionError(`未能确认上传状态：${translateError(err)}`)
    } finally {
      setBusy(null)
      if (id === sequence.current) void refresh()
    }
  }

  async function shutdown() {
    if (!canConfirm) return
    setBusy('shutdown')
    setActionError('')
    const latest = await refresh()
    if (!latest || latest.is_localhost_request !== true || latest.can_shutdown_safely !== true) {
      if (latest) setActionError('服务状态已变化，未执行停服。请核对最新状态。')
      setBusy(null)
      return
    }
    try {
      await systemApi.shutdown()
      setBusy('stopping')
      setConfirm(false)
    } catch (err) {
      setActionError(err instanceof ApiError && err.status === 409
        ? '仍有图片正在识别或内容正在保存，未执行停服。'
        : `无法确认停服结果：${translateError(err)}`)
      setBusy(null)
      void refresh()
    }
  }

  if (busy === 'stopping') return <p role="status" className={`wl-panel ${className}`}>正在安全停服，所有同事将无法访问系统。</p>

  const retry = <Button type="button" variant="outline" disabled={disabled} loading={checking && !busy}
    onClick={() => { setActionError(''); void refresh() }}>重新检查</Button>
  const feedback = <>
    {error && <p role="alert" className="text-wl-danger">无法读取服务状态：{error}。{check && '下方为上次检查结果。'}暂不能确认停服。</p>}
    {actionError && <p role="alert" className="text-wl-danger">{actionError}</p>}
  </>
  const uploadButton = <Button type="button" variant="outline" size="md" loading={busy === 'drain'}
    disabled={disabled || (!!error && !check?.draining)} onClick={toggleUploads}>
    {check?.draining ? '恢复上传' : confirm ? '暂停新上传并等待' : '暂停新上传'}
  </Button>

  return <section className={`wl-panel space-y-4 text-sm text-slate-700 ${className}`}>
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="wl-section-title text-slate-900">服务维护</h3>
      {check && !error && <Badge tone={check.draining ? 'amber' : 'emerald'}>{check.draining ? '已暂停新上传' : '允许新上传'}</Badge>}
      <div className="ml-auto">{retry}</div>
    </div>
    {!confirm && feedback}
    {!check && !error && <p role="status">正在检查服务状态…</p>}
    {check && <>
      <Activity check={check} />
      {!local ? <p className="text-wl-warning">{localOnly}。</p> : <>
        <p className="text-slate-600">退出登录或关闭浏览器不会停服。维护前请通知同事保存并退出。暂停新上传后每 3 秒自动检查一次。</p>
        <div className="flex flex-wrap gap-2">
          {!confirm && uploadButton}
          <Button type="button" variant="danger-outline" size="md" disabled={!!busy || !!error}
            onClick={() => { setActionError(''); setConfirm(true); void refresh() }}>安全停服</Button>
        </div>
        <Modal open={confirm} title="确认安全停服？" intent="danger" dismissible={!busy} onClose={() => setConfirm(false)}
          footer={<div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" size="md" disabled={!!busy} onClick={() => setConfirm(false)}>取消</Button>
            {(check.draining || !check.can_shutdown_safely) && uploadButton}
            <Button type="button" variant="danger" size="md" loading={busy === 'shutdown'} disabled={!canConfirm} onClick={shutdown}>确认停服</Button>
          </div>}>
          <div className="space-y-3 leading-6">
            <p className="font-medium text-wl-danger">停服后所有同事都将无法访问系统。请先确认工作已保存。退出登录或关闭浏览器不会触发停服。</p>
            {feedback}
            {error && retry}
            <Activity check={check} />
            {!error && !check.can_shutdown_safely && <p className="text-wl-warning">暂不能停服。请通知在线同事保存并退出，等待图片识别和保存全部完成。</p>}
            <p role="status" className="text-slate-600">{busy === 'shutdown' ? '正在复查并尝试安全停服…' : '每 3 秒自动复查，满足条件后仍需手动确认停服。'}</p>
          </div>
        </Modal>
      </>}
    </>}
  </section>
}
