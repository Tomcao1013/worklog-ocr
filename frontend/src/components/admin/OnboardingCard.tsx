import { useEffect, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { Link } from 'react-router-dom'
import { translateError } from '../../api/client'
import { systemApi } from '../../api/endpoints'
import type { OnboardingStatus } from '../../api/types'
import { useAuth } from '../../stores/auth'
import { GuidePrompt, useGuide } from '../../stores/guide'
import { openChangePasswordModal } from '../layout/AppShell'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { useToast } from '../ui/Toast'
import { AccessCard } from './AccessCard'

export function OnboardingCard() {
  const { showToast } = useToast()
  const { user, token, badgeCount, badgeError } = useAuth()
  const { mode, replaying, stopReplay, skipGuide } = useGuide()
  const [status, setStatus] = useState<OnboardingStatus>()
  const [refresh, setRefresh] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    let active = true
    systemApi.getOnboardingStatus().then(result => {
      if (active) setStatus(result)
    }).catch(err => {
      if (active) showToast(translateError(err), 'error')
    })
    return () => { active = false }
  }, [refresh, showToast, token])

  async function clearSamples() {
    setClearing(true)
    try {
      const result = await systemApi.clearSampleData()
      showToast(`已删除示例员工 ${result.deleted_employees} 人、工价 ${result.deleted_piece_rates} 条，跳过已引用 ${result.skipped_referenced} 条`, 'success')
      setConfirm(false)
      setRefresh(n => n + 1)
    } catch (err) {
      showToast(translateError(err), 'error')
    } finally {
      setClearing(false)
    }
  }

  if (!status || (status.all_completed && mode === 'hidden' && !status.has_legacy_sample_data)) return null

  const steps = [
    { done: status.initial_password_changed, label: '修改初始管理员密码', action: user?.username === 'admin'
      ? <Button variant="outline" size="sm" onClick={openChangePasswordModal}>修改密码</Button>
      : <span>请联系初始管理员（admin）修改初始密码</span> },
    { done: status.formal_master_data_ready, label: '导入正式员工花名册与工价库', action: <Link to="/admin/master-data">去基础资料</Link> },
    { done: status.finance_account_ready, label: '创建财务人员账号', action: <Link to="/admin/users">去账号管理</Link> },
    { done: status.real_ocr_configured && status.has_real_ocr_submission, label: '配置视觉服务并完成 1 次真实识别实测',
      hint: '请财务上传真实工单并识别成功，模拟模式不算实测。', action: <Link to="/admin/settings">去系统设置</Link> },
  ]
  const completed = steps.filter(step => step.done).length
  const next = steps.findIndex(step => !step.done)
  const showAll = expanded || replaying

  return (
    <section className="mb-4 space-y-2 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm text-slate-700">
      {!status.all_completed ? <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-3 font-medium tabular-nums">
            上线准备 {completed}/4
            <progress aria-label="上线准备进度" className="h-1.5 w-24 accent-emerald-600" max={4} value={completed} />
          </h2>
          <button type="button" aria-expanded={showAll} onClick={replaying ? stopReplay : () => setExpanded(!expanded)}
            className="flex min-h-8 items-center gap-1 text-wl-strong hover:underline">
            {replaying ? '关闭回看' : expanded ? '收起' : '查看全部'}<ChevronDown size={16} className={showAll ? 'rotate-180' : ''} />
          </button>
        </div>
        <ol className="space-y-2">
          {steps.map(({ label, done, action, hint }, index) => (showAll || index === next) && (
            <li key={label} className="flex flex-wrap items-center gap-2">
              <span aria-label={done ? '已完成' : '未完成'} className={`flex size-5 shrink-0 items-center justify-center rounded-full text-xs ${done ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}>
                {done ? <Check size={14} /> : index + 1}
              </span>
              <span className={done ? 'text-slate-500' : ''}>{label}{!done && hint && <span className="block text-xs text-slate-600">{hint}</span>}</span>
              {!done && <span className="[&>a]:inline-flex [&>a]:min-h-8 [&>a]:items-center [&>a]:text-wl-strong [&>a]:hover:underline">{action}</span>}
            </li>
          ))}
        </ol>
        {showAll && <AccessCard compact className="border-t border-wl-border pt-3" />}
      </> : mode === 'full' ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div><strong>首次审核提示</strong> · 看金额变动 → 核实异常项 → 决定通过或退回
            {!badgeError && badgeCount === 0 && <p className="text-slate-600">当前暂无待审核单据，等待财务提交后即可开始首次审核。</p>}
          </div>
          <button type="button" className="min-h-8 hover:underline" onClick={replaying ? stopReplay : skipGuide}>{replaying ? '关闭回看' : '跳过'}</button>
        </div>
      ) : <GuidePrompt />}
      {status.has_legacy_sample_data && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
        <span>历史示例数据：员工 {status.sample_employee_count} 人，工价 {status.sample_piece_rate_count} 条</span>
        <Button variant="outline" onClick={() => setConfirm(true)}>一键清空示例数据</Button>
      </div>}
      <Modal open={confirm} title="确认清空示例数据？" intent="danger" dismissible={!clearing} onClose={() => setConfirm(false)}
        footer={<>
          <Button variant="outline" disabled={clearing} onClick={() => setConfirm(false)}>取消</Button>
          <Button variant="danger" loading={clearing} onClick={clearSamples}>确认清空</Button>
        </>}>
        仅删除未被引用的示例员工和示例工价，已被引用的数据将跳过。删除后无法恢复。
      </Modal>
    </section>
  )
}
