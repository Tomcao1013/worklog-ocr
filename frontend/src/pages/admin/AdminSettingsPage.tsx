import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  RefreshCw,
  RotateCcw,
  Save,
} from 'lucide-react'
import { useLocation } from 'react-router-dom'
import { PageFrame } from '../../components/layout/PageFrame'
import { BackupPanel } from '../../components/admin/BackupPanel'
import { ServiceMaintenance } from '../../components/admin/ServiceMaintenance'
import { ApiError } from '../../api/client'
import { useRegisterNavigationGuard } from '../../stores/navigationGuard'
import { adminApi, adminSettingsApi, systemApi } from '../../api/endpoints'
import type {
  EnvOnlySetting,
  OCRTestRequest,
  OCRTestResponse,
  SettingSource,
  SettingsItemOut,
  SettingsResponse,
  SettingsRollbackPreview,
} from '../../api/types'
import { Badge, type BadgeTone } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { useAuth } from '../../stores/auth'
import { EMPTY, formatBytes, formatDateTime, formatLatency, formatNumber } from '../../utils/format'
import {
  buildSettingsUpdatePayload,
  type SettingDraftState,
  validateSettingField,
} from '../../utils/settings'

const SETTING_GROUPS = [
  { key: 'ocr', title: '识别服务' },
  { key: 'business', title: '业务规则' },
  { key: 'backup', title: '数据与备份' },
] as const

const fieldRow = 'grid grid-cols-1 gap-x-5 gap-y-2 px-5 py-4 md:grid-cols-12 md:items-start'

const SOURCE_META: Record<SettingSource, { label: string; tone: BadgeTone }> = {
  db: { label: '自定义', tone: 'blue' },
  env: { label: '环境变量', tone: 'amber' },
  default: { label: '默认值', tone: 'slate' },
}

const CHOICE_LABELS: Record<string, Record<string, string>> = {
  'ocr.provider': {
    mock: '模拟（不调用接口）',
    vision_api: '视觉模型接口',
  },
  'ocr.structured_mode': {
    auto: '自动',
    json_schema: '严格格式',
    json_object: 'JSON 对象',
    mock: '模拟',
  },
  'export.default_format': {
    xlsx: 'Excel 工作簿',
    csv: 'CSV（UTF-8）',
  },
}

function buildInitialDraft(items: SettingsItemOut[]): SettingDraftState {
  const values: Record<string, unknown> = {}
  for (const item of items) {
    if (item.is_secret) {
      values[item.key] = ''
    } else if (item.value_type === 'bool') {
      values[item.key] = Boolean(item.value)
    } else if (item.value === null || item.value === undefined) {
      values[item.key] = ''
    } else {
      values[item.key] = String(item.value)
    }
  }
  return { values, cleared: {} }
}

const thresholds = ['validation.ocr_low_confidence_threshold', 'validation.workload_high_warning_threshold', 'reconcile.max_reasonable_price']
const connectionKeys = ['ocr.provider', 'ocr.api_base_url', 'ocr.api_key', 'ocr.model', 'ocr.structured_mode', 'ocr.timeout_seconds']

function displayValue(item: SettingsItemOut, value: unknown) {
  if (item.is_secret) return value ? '已配置（sk-****）' : '未配置'
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  return CHOICE_LABELS[item.key]?.[String(value)] ?? (String(value ?? '') || '空')
}

function fallback(item: SettingsItemOut) {
  return `${item.fallback_source === 'env' ? '环境变量' : '系统默认'}：${displayValue(item, item.fallback_value)}`
}

type DraftAction = 'reload' | 'reset'

export function AdminSettingsPage() {
  const { refreshUser } = useAuth()
  const { showToast } = useToast()

  const { hash, key } = useLocation()
  const [maintenanceOpen, setMaintenanceOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)

  useEffect(() => {
    setMaintenanceOpen(hash === '#maintenance')
  }, [hash, key])

  useEffect(() => {
    if (loading || (hash !== '#backup' && hash !== '#maintenance')) return
    document.getElementById(hash.slice(1))?.scrollIntoView()
  }, [hash, key, loading])
  const [saving, setSaving] = useState(false)
  const [preview, setPreview] = useState<SettingsRollbackPreview | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [testingOcr, setTestingOcr] = useState(false)
  const [conflictNotice, setConflictNotice] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<DraftAction | null>(null)
  const loadSeq = useRef(0)
  const testSeq = useRef(0)

  const [items, setItems] = useState<SettingsItemOut[]>([])
  const [envOnly, setEnvOnly] = useState<EnvOnlySetting[]>([])
  const [draft, setDraft] = useState<SettingDraftState>({ values: {}, cleared: {} })
  const [replacing, setReplacing] = useState(false)
  const [showVision, setShowVision] = useState(false)
  const [impact, setImpact] = useState('')
  const [confirmSave, setConfirmSave] = useState(false)
  const navigation = useRef<((saved: boolean) => void) | null>(null)
  const [ocrTestResult, setOcrTestResult] = useState<OCRTestResponse | null>(null)

  const clearTest = useCallback(() => {
    testSeq.current++
    setOcrTestResult(null)
    setTestingOcr(false)
  }, [])

  const applySettings = useCallback((res: SettingsResponse) => {
    setConflictNotice(null)
    setItems(res.items)
    setEnvOnly(res.env_only)
    setDraft(buildInitialDraft(res.items))
    setReplacing(false)
  }, [])

  async function previewRollback() {
    setPreviewing(true)
    try {
      setPreview(await adminSettingsApi.getRollbackPreview())
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '加载回滚预览失败', 'error')
    } finally {
      setPreviewing(false)
    }
  }

  async function rollback() {
    if (!preview?.available || preview.audit_log_id == null || preview.blocked_reason) return
    setSaving(true)
    try {
      const result = await adminSettingsApi.rollback(preview.audit_log_id)
      clearTest()
      applySettings(result.settings)
      void refreshUser()
      setPreview(null)
      const skipped = result.skipped_secret_keys.join('、')
      showToast(`已回滚上一版配置${skipped ? `，已跳过密钥项：${skipped}` : ''}`, 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '回滚配置失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  async function downloadDiagnostic() {
    setDownloading(true)
    try {
      await systemApi.downloadDiagnosticBundle()
      showToast('已导出诊断包，所有 API 密钥、密码和加密密钥均已自动脱敏', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出诊断包失败', 'error')
    } finally {
      setDownloading(false)
    }
  }

  const loadSettings = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    clearTest()
    try {
      const res = await adminApi.getSettings()
      if (seq !== loadSeq.current) return
      applySettings(res)
      setLoadFailed(false)
    } catch (err) {
      if (seq !== loadSeq.current) return
      setLoadFailed(true)
      showToast(err instanceof ApiError ? err.message : '加载系统配置失败', 'error')
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [showToast, clearTest, applySettings])

  useEffect(() => {
    void loadSettings()
    return () => {
      loadSeq.current++
      testSeq.current++
    }
  }, [loadSettings])

  const fieldErrors = useMemo(() => {
    const errors: Record<string, string> = {}
    for (const item of items) {
      const err = validateSettingField(item, draft.values[item.key], Boolean(draft.cleared[item.key]))
      if (err) {
        errors[item.key] = err
      }
    }
    return errors
  }, [items, draft])

  const errorCount = Object.keys(fieldErrors).length

  const pendingPayload = useMemo(
    () => buildSettingsUpdatePayload(items, draft),
    [items, draft],
  )
  // 无法解析的数字不会进入保存载荷，但仍是未保存的修改。
  const dirtyCount = new Set([...pendingPayload.items.map(item => item.key), ...Object.keys(fieldErrors)]).size
  useRegisterNavigationGuard({
    isDirty: () => dirtyCount > 0,
    flushSave: async () => {
      if (errorCount || loading) return false
      return new Promise<boolean>(resolve => {
        navigation.current = resolve
        setConfirmSave(true)
      })
    },
  })
  const finishConfirmation = (saved: boolean) => {
    setConfirmSave(false)
    if (!saved && draft.resaveUrl) setDraft(prev => ({ ...prev, resaveUrl: false }))
    navigation.current?.(saved)
    navigation.current = null
  }

  const changes = useMemo(() => pendingPayload.items.map(change => {
    const item = items.find(i => i.key === change.key)!
    return { item, change, next: change.clear ? item.fallback_value : change.value }
  }), [items, pendingPayload])
  const thresholdDraft = thresholds.some(key => fieldErrors[key]) ? '{}' : JSON.stringify(Object.fromEntries(
    changes.filter(({ item }) => thresholds.includes(item.key)).map(({ item, next }) => [item.key, next]),
  ))
  useEffect(() => {
    setImpact('')
    if (thresholdDraft === '{}') return
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const { sample_size, current_hits, proposed_hits, delta } = await adminSettingsApi.simulateImpact(JSON.parse(thresholdDraft))
        if (active) setImpact(`基于近 ${sample_size} 条记录：当前触发 ${current_hits} 次 → 调整后触发 ${proposed_hits} 次 (${Number(delta) > 0 ? '+' : ''}${delta})`)
      } catch {
        if (active) setImpact('暂时无法推演阈值影响')
      }
    }, 300)
    return () => { active = false; window.clearTimeout(timer) }
  }, [thresholdDraft])
  const provider = items.find(item => item.key === 'ocr.provider')
  const mock = (draft.cleared['ocr.provider'] ? provider?.fallback_value : draft.values['ocr.provider']) === 'mock'

  const groupedItems = useMemo(() => {
    const map: Record<typeof SETTING_GROUPS[number]['key'], SettingsItemOut[]> = {
      ocr: [], business: [], backup: [],
    }
    for (const item of items) {
      const group = item.group === 'ocr' || item.group === 'backup' ? item.group : 'business'
      map[group].push(item)
    }
    return map
  }, [items])

  const handleValueChange = (key: string, nextValue: unknown) => {
    if (key.startsWith('ocr.')) clearTest()
    if (key === 'ocr.provider') setShowVision(false)
    setDraft((prev) => ({
      resaveUrl: key !== 'ocr.api_base_url' && prev.resaveUrl,
      values: { ...prev.values, [key]: nextValue },
      cleared: { ...prev.cleared, [key]: false },
    }))
  }

  const handleClearToggle = (item: SettingsItemOut, checked: boolean) => {
    if (item.key.startsWith('ocr.')) clearTest()
    setDraft((prev) => ({
      resaveUrl: item.key !== 'ocr.api_base_url' && prev.resaveUrl,
      values: item.is_secret && checked ? { ...prev.values, [item.key]: '' } : prev.values,
      cleared: { ...prev.cleared, [item.key]: checked },
    }))
  }

  const handleDraftAction = (action: DraftAction, confirmed = false) => {
    if (dirtyCount > 0 && !confirmed) {
      setPendingAction(action)
      return
    }
    setPendingAction(null)
    if (action === 'reload') {
      void loadSettings()
      return
    }
    clearTest()
    setDraft(buildInitialDraft(items))
    setReplacing(false)
    setConflictNotice(null)
  }

  const handleSave = async () => {
    if (errorCount > 0) {
      const firstError = Object.values(fieldErrors)[0]
      showToast(firstError || '请先修正标红的配置项', 'warning')
      return
    }
    if (pendingPayload.items.length === 0) {
      showToast('当前没有需要保存的变更', 'info')
      return
    }

    setSaving(true)
    setConflictNotice(null)
    try {
      const updated = await adminApi.updateSettings(pendingPayload)
      void refreshUser()
      clearTest()
      applySettings(updated)
      finishConfirmation(true)
      showToast(`已保存 ${formatNumber(dirtyCount)} 项配置`, 'success')
    } catch (err) {
      finishConfirmation(false)
      if (err instanceof ApiError && err.status === 409) {
        const msg = '设置已被其他人修改，重新加载前请先保留本次修改。'
        setConflictNotice(msg)
        showToast(msg, 'error', 6000)
      } else {
        showToast(err instanceof ApiError ? err.message : '保存配置失败', 'error')
      }
    } finally {
      setSaving(false)
    }
  }

  const handleTestOcr = async () => {
    const req: OCRTestRequest & { clear_keys: string[] } = { clear_keys: [] }
    for (const key of connectionKeys) {
      if (fieldErrors[key]) {
        showToast(`请先修正：${fieldErrors[key]}`, 'warning')
        return
      }
      const value = String(draft.values[key] ?? '').trim()
      if (draft.cleared[key]) req.clear_keys.push(key)
      // 连接探测接口的上限为 10 秒，实际 OCR 可配置到 300 秒。
      else if (key === 'ocr.timeout_seconds') req.timeout_seconds = Math.min(10, Number(value))
      else if (key !== 'ocr.api_key' || value) Object.assign(req, { [key.slice(4)]: value })
    }

    const seq = ++testSeq.current
    setOcrTestResult(null)
    setTestingOcr(true)
    try {
      const res = await adminApi.testOcrSettings(req)
      if (seq !== testSeq.current) return
      setOcrTestResult(res)
      if (res.ok) {
        showToast('连接成功', 'success')
      } else {
        showToast(`连接失败：${res.message}`, 'error', 5000)
      }
    } catch (err) {
      if (seq !== testSeq.current) return
      showToast(err instanceof ApiError ? err.message : '连接测试失败', 'error')
    } finally {
      if (seq === testSeq.current) setTestingOcr(false)
    }
  }

  const renderControl = (item: SettingsItemOut) => {
    const rawValue = draft.cleared[item.key] && !item.is_secret ? item.fallback_value : draft.values[item.key]
    const isCleared = Boolean(draft.cleared[item.key])
    const error = fieldErrors[item.key]
    const inputBorder = error
      ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-500/20'
      : 'border-slate-300 focus:border-blue-500 focus:ring-blue-500/20'

    // Secret field
    if (item.is_secret || item.value_type === 'secret') {
      if (isCleared) return <div>待清除 · {fallback(item)} <Button variant="outline" size="xs" disabled={saving} onClick={() => handleClearToggle(item, false)}>撤销</Button></div>
      if (item.has_value && !replacing) return (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          已配置（sk-****）
          <Button variant="outline" size="xs" disabled={saving} onClick={() => setReplacing(true)}>更换</Button>
          <Button size="xs" variant="danger-outline" disabled={saving || item.source !== 'db'} onClick={() => handleClearToggle(item, true)}>清除</Button>
        </div>
      )
      return (
          <div className="flex items-center gap-2">
            <input
              id={item.key}
              type="password"
              value={String(rawValue ?? '')}
              disabled={isCleared || saving}
              autoComplete="new-password"
              placeholder={item.has_value ? '输入新密钥，留空不更换' : '输入密钥'}
              onChange={(e) => handleValueChange(item.key, e.target.value)}
              className={`h-9 min-w-0 flex-1 rounded-md border bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:ring-2 disabled:bg-slate-100 disabled:text-slate-400 ${inputBorder}`}
            />
            {item.has_value && <Button variant="outline" size="xs" disabled={saving} onClick={() => { handleValueChange(item.key, ''); setReplacing(false) }}>取消</Button>}
          </div>
      )
    }

    // Choices -> <select>
    if (item.constraints.choices && item.constraints.choices.length > 0) {
      const labelMap = CHOICE_LABELS[item.key] ?? {}
      return (
        <select
          id={item.key}
          value={String(rawValue ?? '')}
          disabled={isCleared || saving}
          onChange={(e) => handleValueChange(item.key, e.target.value)}
          className={`h-9 w-full max-w-xs rounded-md border bg-white px-3 text-sm text-slate-900 focus:ring-2 disabled:bg-slate-100 disabled:text-slate-400 ${inputBorder}`}
        >
          {item.constraints.choices.map((choice) => (
            <option key={choice} value={choice}>
              {labelMap[choice] ?? choice}
            </option>
          ))}
        </select>
      )
    }

    // Bool -> toggle switch
    if (item.value_type === 'bool') {
      const checked = Boolean(rawValue)
      return (
        <label className="inline-flex items-center gap-2.5 select-none cursor-pointer">
          <input
            id={item.key}
            type="checkbox"
            checked={checked}
            disabled={isCleared || saving}
            onChange={(e) => handleValueChange(item.key, e.target.checked)}
            className="h-4 w-4 rounded-md border-slate-300 text-blue-600 focus:ring-blue-500/30"
          />
          <span className="text-sm font-medium text-slate-700">
            {checked ? '已开启' : '已关闭'}
          </span>
        </label>
      )
    }

    // Int / Float -> <input type="number"> with min/max hint
    if (item.value_type === 'int' || item.value_type === 'float') {
      const { min, max } = item.constraints
      const byteHint = item.key === 'upload.max_image_bytes' ? formatBytes(rawValue) : null
      return (
        <div className="max-w-xs space-y-1">
          <input
            id={item.key}
            type="number"
            value={String(rawValue ?? '')}
            disabled={isCleared || saving}
            min={min}
            max={max}
            step={item.value_type === 'int' ? 1 : 'any'}
            onChange={(e) => handleValueChange(item.key, e.target.value)}
            className={`h-9 w-full rounded-md border bg-white px-3 text-sm text-slate-900 tabular-nums focus:ring-2 disabled:bg-slate-100 disabled:text-slate-400 ${inputBorder}`}
          />
          {(min !== undefined || max !== undefined || byteHint) && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 tabular-nums">
              <span>
                {min !== undefined && max !== undefined
                  ? `允许范围：${formatNumber(min)}–${formatNumber(max)}`
                  : min !== undefined
                    ? `最小值：${formatNumber(min)}`
                    : max !== undefined
                      ? `最大值：${formatNumber(max)}`
                      : ''}
              </span>
              {byteHint && <span className="font-medium text-slate-600">{byteHint}</span>}
            </div>
          )}
        </div>
      )
    }

    // Default string input
    return (
      <input
        id={item.key}
        type="text"
        value={String(rawValue ?? '')}
        disabled={isCleared || saving}
        onChange={(e) => handleValueChange(item.key, e.target.value)}
        className={`h-9 w-full min-w-0 ${item.key === 'ocr.default_unit' ? 'max-w-xs' : ''} rounded-md border bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:ring-2 disabled:bg-slate-100 disabled:text-slate-400 ${inputBorder}`}
      />
    )
  }

  return (
    <PageFrame variant="form">
      {/* Header & Top Action Bar */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <h1 className="wl-page-title">系统设置</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="md" loading={downloading} onClick={downloadDiagnostic}
            title="自动脱敏所有 API 密钥、密码和加密密钥">导出脱敏诊断包</Button>
          <Button variant="outline" size="md" loading={previewing} disabled={loading || saving} onClick={previewRollback}>回滚上一版配置</Button>
          <Button
            variant="outline"
            size="md"
            onClick={() => handleDraftAction('reload')}
            disabled={loading || saving}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            重新加载
          </Button>
          {dirtyCount > 0 && (
            <Button variant="secondary" size="md" onClick={() => handleDraftAction('reset')} disabled={loading || saving}>
              <RotateCcw className="h-3.5 w-3.5" />
              放弃修改 ({formatNumber(dirtyCount)})
            </Button>
          )}
          <Button
            size="md"
            onClick={() => setConfirmSave(true)}
            loading={saving}
            disabled={loading || dirtyCount === 0 || errorCount > 0}
          >
            <Save className="h-3.5 w-3.5" />
            保存配置{dirtyCount > 0 ? ` (${formatNumber(dirtyCount)})` : ''}
          </Button>
        </div>
      </div>

      {/* Conflict Alert */}
      {conflictNotice && (
        <div role="alert" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
            <span>{conflictNotice}</span>
          </div>
          <Button variant="outline" disabled={loading || saving} onClick={() => handleDraftAction('reload')}>
            重新加载
          </Button>
        </div>
      )}

      {loading ? (
        <div role="status" className="wl-panel divide-y divide-slate-100 p-0 motion-safe:animate-pulse">
          <span className="sr-only">正在加载系统设置…</span>
          <div className="flex items-center justify-between px-5 py-4">
            <div className="h-5 w-24 rounded bg-slate-200" />
            <div className="h-9 w-24 rounded bg-slate-100" />
          </div>
          {['max-w-xs', '', '', '', 'max-w-xs'].map((width, index) => (
            <div key={index} className={fieldRow}>
              <div className="space-y-2 md:col-span-4">
                <div className="h-4 w-28 rounded bg-slate-200" />
                <div className="h-3 w-3/4 rounded bg-slate-100" />
              </div>
              <div className={`h-9 rounded-md bg-slate-100 md:col-span-8 ${width}`} />
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-slate-200 bg-white">
          <EmptyState
            title={loadFailed ? '系统设置加载失败' : '暂无可配置项'}
            action={
              <Button variant="outline" onClick={() => handleDraftAction('reload')}>
                重试
              </Button>
            }
          />
        </div>
      ) : (
        <div className="space-y-6">
          {SETTING_GROUPS.map((group) => {
            const groupItems = groupedItems[group.key]
            if (groupItems.length === 0) return null

            return (
              <section
                key={group.key}
                id={group.key === 'backup' ? 'backup' : undefined}
                className="wl-panel scroll-mt-20 p-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
                  <h2 className="wl-section-title">{group.title}</h2>
                  {group.key === 'ocr' && (
                    <Button
                      variant="outline"
                      size="md"
                      loading={testingOcr}
                      disabled={saving}
                      onClick={() => void handleTestOcr()}
                    >
                      测试连接
                    </Button>
                  )}
                </div>

                {group.key === 'business' && thresholdDraft !== '{}' && <p role="status" className="bg-blue-50 px-5 py-3 text-sm text-blue-900">{impact || '正在推演阈值影响…'}</p>}
                {group.key === 'ocr' && mock && <Button variant="outline" size="sm" className="mx-5 mt-4" aria-expanded={showVision} onClick={() => setShowVision(!showVision)}>{showVision ? '收起' : '展开'}视觉模型配置</Button>}
                {/* OCR Test Result Card */}
                {group.key === 'ocr' && ocrTestResult && (
                  <div role="status" className="border-b border-slate-200 px-5 py-4 [overflow-wrap:anywhere]">
                    <div
                      className={`rounded-lg border p-4 text-sm ${
                        ocrTestResult.ok
                          ? 'border-emerald-200 bg-emerald-50/70 text-emerald-950'
                          : 'border-rose-200 bg-rose-50/70 text-rose-950'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold">连接测试</span>
                        <Badge tone={ocrTestResult.ok ? 'emerald' : 'rose'}>
                          {ocrTestResult.ok ? '成功' : '失败'}
                        </Badge>
                      </div>

                      {!ocrTestResult.ok && (
                        <p className="mt-2 text-xs leading-relaxed opacity-90">
                          {ocrTestResult.message}
                        </p>
                      )}

                      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 border-t border-slate-900/10 pt-3 text-xs sm:grid-cols-5">
                        <div>
                          <dt className="opacity-65">服务商</dt>
                          <dd className="mt-0.5 font-medium">
                            {CHOICE_LABELS['ocr.provider'][ocrTestResult.provider] ?? ocrTestResult.provider}
                          </dd>
                        </div>
                        <div>
                          <dt className="opacity-65">模型</dt>
                          <dd className="mt-0.5 font-mono font-medium break-words">
                            {ocrTestResult.model || <span className="text-slate-300">{EMPTY}</span>}
                          </dd>
                        </div>
                        <div>
                          <dt className="opacity-65">耗时</dt>
                          <dd className="mt-0.5 font-medium tabular-nums">
                            {formatLatency(ocrTestResult.latency_ms)}
                          </dd>
                        </div>
                        <div>
                          <dt className="opacity-65">输出格式</dt>
                          <dd className="mt-0.5 font-medium">
                            {CHOICE_LABELS['ocr.structured_mode'][ocrTestResult.structured_mode_used ?? '']
                              ?? <span className="text-slate-300">{EMPTY}</span>}
                          </dd>
                        </div>
                        <div>
                          <dt className="opacity-65">严格格式</dt>
                          <dd className="mt-0.5 font-medium">
                            {ocrTestResult.json_schema_supported === true
                              ? '支持'
                              : ocrTestResult.json_schema_supported === false
                                ? '不支持'
                                : <span className="text-slate-300">{EMPTY}</span>}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  </div>
                )}

                <div className="divide-y divide-slate-100">
                  {groupItems.map((item) => {
                    if (mock && !showVision && group.key === 'ocr' && !['ocr.provider', 'ocr.default_unit', 'ocr.image_max_edge'].includes(item.key) && !fieldErrors[item.key]) return null
                    const sourceMeta = SOURCE_META[item.source] ?? SOURCE_META.default
                    const error = fieldErrors[item.key]
                    const isCleared = Boolean(draft.cleared[item.key])
                    return (
                      <div
                        key={item.key}
                        className={fieldRow}
                      >
                        <div className="min-w-0 [overflow-wrap:anywhere] md:col-span-4">
                          <div className="flex flex-wrap items-center gap-2">
                            <label htmlFor={item.key} title={item.key} className="text-sm font-medium text-slate-900">
                              {item.label}
                            </label>
                            <Badge tone={sourceMeta.tone} size="xs">
                              {sourceMeta.label}
                            </Badge>
                          </div>
                          <p className="mt-1 text-xs leading-relaxed text-slate-500">
                            {item.description}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-slate-500">
                            {item.updated_at && (
                              <span className="tabular-nums">
                                最近更新：{formatDateTime(item.updated_at)}
                              </span>
                            )}
                            {item.is_secret && item.source === 'db' && <span>清除后继承{fallback(item)}</span>}
                            {!item.is_secret && item.source === 'db' && (
                              <label className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-700 select-none cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={isCleared}
                                  disabled={saving}
                                  onChange={(e) => handleClearToggle(item, e.target.checked)}
                                  className="h-3 w-3 rounded-md border-slate-300 text-amber-600 focus:ring-amber-500/30"
                                />
                                <span>恢复默认（{fallback(item)}）</span>
                              </label>
                            )}
                          </div>
                        </div>

                        <div className="min-w-0 md:col-span-8">
                          {renderControl(item)}
                          {item.key === 'ocr.api_base_url' && item.needs_url_resave && !isCleared && draft.values[item.key] === item.value && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-amber-800">
                              旧地址中的凭据、查询参数或片段已隐藏，确认保存后将移除。
                              <Button size="xs" variant="outline" disabled={saving || errorCount > 0} onClick={() => {
                                setDraft(prev => ({ ...prev, resaveUrl: true }))
                                setConfirmSave(true)
                              }}>保存不含隐藏内容的地址</Button>
                            </div>
                          )}
                          {error && (
                            <p role="alert" className="mt-1.5 text-xs text-rose-600">{error}</p>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
                {group.key === 'backup' && <BackupPanel intervalVersion={groupItems[0].version} />}
              </section>
            )
          })}

          {/* Bottom Save Bar */}
          <div className="wl-panel flex flex-wrap items-center justify-between gap-3">
            <div role="status" className="text-sm text-slate-600">
              {errorCount > 0 ? (
                <span className="font-medium text-rose-600">
                  有 {formatNumber(errorCount)} 项设置需要修改
                </span>
              ) : dirtyCount > 0 ? (
                <span>
                  有 <strong className="text-slate-800">{formatNumber(dirtyCount)}</strong> 项修改待保存
                </span>
              ) : (
                <span>已保存</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {dirtyCount > 0 && (
                <Button size="md" variant="secondary" onClick={() => handleDraftAction('reset')} disabled={loading || saving}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  放弃修改
                </Button>
              )}
              <Button
                size="md"
                onClick={() => setConfirmSave(true)}
                loading={saving}
                disabled={dirtyCount === 0 || errorCount > 0}
              >
                <Save className="h-3.5 w-3.5" />
                保存配置
              </Button>
            </div>
          </div>
        </div>
      )}
      <section id="maintenance" className="wl-panel mt-6 scroll-mt-20">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="wl-section-title">服务维护</h2>
            <p className="mt-1 text-sm text-slate-600">维护操作不会保存配置。收起后不会自动恢复上传。</p>
          </div>
          <Button type="button" variant="outline" size="md" aria-expanded={maintenanceOpen} onClick={() => setMaintenanceOpen(!maintenanceOpen)}>
            {maintenanceOpen ? '收起服务维护' : '查看服务维护'}
          </Button>
        </div>
        {maintenanceOpen && <ServiceMaintenance className="mt-4 rounded-none border-0 border-t px-0 pb-0 [&_h3]:hidden" />}
      </section>
      {!loading && items.length > 0 && (
        <section className="mt-6 text-slate-600">
          <div className="flex items-center gap-2">
            <h2 className="wl-section-title">环境变量</h2>
            <Badge tone="slate">只读</Badge>
          </div>
          <p className="mt-1 text-xs">{envOnly.length ? '以下设置只能在服务器上修改。' : '暂无只读环境变量'}</p>
          <dl className="mt-3 divide-y divide-slate-200">
            {envOnly.map(item => (
              <div key={item.key} className="grid gap-x-5 gap-y-1 py-2 md:grid-cols-12">
                <dt title={item.key} className="font-medium md:col-span-4">{item.label}</dt>
                <dd className="text-xs leading-relaxed md:col-span-8">{item.description}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      <Modal open={preview !== null} title="回滚上一版配置" onClose={() => { if (!saving) setPreview(null) }}
        footer={<>
          <Button variant="outline" disabled={saving} onClick={() => setPreview(null)}>取消</Button>
          <Button variant="danger" loading={saving} onClick={rollback}
            disabled={!preview?.available || preview.audit_log_id == null || Boolean(preview.blocked_reason)}>确认回滚</Button>
        </>}>
        {preview && <div className="space-y-3 text-sm text-slate-700">
          {preview.audit_log_id != null && <p>{formatDateTime(preview.created_at)} · {preview.actor_name || EMPTY} · 审计日志 #{preview.audit_log_id}</p>}
          {!preview.available && <p>暂无可回滚的配置变更。</p>}
          {preview.changes.length > 0 && <table className="w-full table-fixed text-left text-xs">
            <thead><tr><th>配置项</th><th>当前值</th><th>回滚目标值</th></tr></thead>
            <tbody>{preview.changes.map(change => (
              <tr key={change.key} className="border-t border-slate-200 break-all align-top">
                <td className="py-2 pr-2">{change.label || change.key}</td>
                <td className="py-2 pr-2">{String(change.current_value ?? EMPTY)}</td>
                <td className="py-2">{String(change.target_value ?? EMPTY)}{change.target_clear && '（恢复默认来源）'}</td>
              </tr>
            ))}</tbody>
          </table>}
          <p className="break-all rounded bg-amber-50 p-2 text-amber-900">
            API 密钥项不会从审计日志恢复，请手动维护。
            {preview.skipped_secret_keys.length > 0 && `已跳过：${preview.skipped_secret_keys.join('、')}`}
          </p>
          {dirtyCount > 0 && <p>确认回滚将放弃 {dirtyCount} 项未保存的修改。</p>}
          {preview.blocked_reason && <p role="alert" className="rounded bg-rose-50 p-2 text-rose-800">{preview.blocked_reason}</p>}
        </div>}
      </Modal>
      <Modal open={confirmSave} title="核对配置变更" onClose={() => { if (!saving) finishConfirmation(false) }}
        footer={<>
          <Button variant="outline" disabled={saving} onClick={() => finishConfirmation(false)}>取消</Button>
          <Button loading={saving} onClick={() => void handleSave()}>确认保存</Button>
        </>}>
        {changes.map(({ item, change, next }) => (
          <div key={item.key} className="border-b border-slate-100 py-2 break-all">
            <strong>{item.label}：</strong>
            {item.is_secret ? (change.clear ? '已清除' : '已更新') : `${item.needs_url_resave ? '旧地址（含隐藏内容）' : displayValue(item, item.value)} → ${change.clear ? fallback(item) : displayValue(item, next)}`}
          </div>
        ))}
      </Modal>
      <Modal
        open={pendingAction !== null}
        title="放弃修改"
        onClose={() => setPendingAction(null)}
        footer={
          <>
            <Button variant="outline" onClick={() => setPendingAction(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => pendingAction && handleDraftAction(pendingAction, true)}
            >
              {pendingAction === 'reload' ? '放弃并重新加载' : '确认放弃'}
            </Button>
          </>
        }
      >
        放弃 {formatNumber(dirtyCount)} 项未保存的修改？
      </Modal>
    </PageFrame>
  )
}
