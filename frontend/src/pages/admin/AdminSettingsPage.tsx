import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi } from '../../api/endpoints'
import type {
  EnvOnlySetting,
  OCRTestRequest,
  OCRTestResponse,
  SettingSource,
  SettingsItemOut,
} from '../../api/types'
import { Badge, type BadgeTone } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { EMPTY, formatBytes, formatDateTime, formatLatency, formatNumber } from '../../utils/format'
import {
  buildSettingsUpdatePayload,
  type SettingDraftState,
  validateSettingField,
} from '../../utils/settings'

interface GroupMeta {
  key: 'ocr' | 'validation' | 'upload_export'
  title: string
}

const SETTING_GROUPS: GroupMeta[] = [
  { key: 'ocr', title: '识别服务' },
  { key: 'validation', title: '校验阈值' },
  { key: 'upload_export', title: '上传与导出' },
]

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

type DraftAction = 'reload' | 'reset'

export function AdminSettingsPage() {
  const { showToast } = useToast()

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testingOcr, setTestingOcr] = useState(false)
  const [conflictNotice, setConflictNotice] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<DraftAction | null>(null)
  const loadSeq = useRef(0)
  const testSeq = useRef(0)

  const [items, setItems] = useState<SettingsItemOut[]>([])
  const [envOnly, setEnvOnly] = useState<EnvOnlySetting[]>([])
  const [draft, setDraft] = useState<SettingDraftState>({ values: {}, cleared: {} })
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({})
  const [ocrTestResult, setOcrTestResult] = useState<OCRTestResponse | null>(null)

  const clearTest = useCallback(() => {
    testSeq.current++
    setOcrTestResult(null)
    setTestingOcr(false)
  }, [])

  const loadSettings = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    clearTest()
    try {
      const res = await adminApi.getSettings()
      if (seq !== loadSeq.current) return
      setConflictNotice(null)
      setItems(res.items)
      setEnvOnly(res.env_only)
      setDraft(buildInitialDraft(res.items))
      setVisibleSecrets({})
    } catch (err) {
      if (seq !== loadSeq.current) return
      showToast(err instanceof ApiError ? err.message : '加载系统配置失败', 'error')
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [showToast, clearTest])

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
  const dirtyCount = pendingPayload.items.length
  useEffect(() => {
    if (!dirtyCount) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [dirtyCount])

  const groupedItems = useMemo(() => {
    const map: Record<string, SettingsItemOut[]> = {
      ocr: [],
      validation: [],
      upload_export: [],
    }
    for (const item of items) {
      if (map[item.group]) {
        map[item.group].push(item)
      } else {
        map.upload_export.push(item)
      }
    }
    return map
  }, [items])

  const handleValueChange = (key: string, nextValue: unknown) => {
    if (key.startsWith('ocr.')) clearTest()
    setDraft((prev) => ({
      values: { ...prev.values, [key]: nextValue },
      cleared: { ...prev.cleared, [key]: false },
    }))
  }

  const handleClearToggle = (item: SettingsItemOut, checked: boolean) => {
    if (item.key.startsWith('ocr.')) clearTest()
    setDraft((prev) => ({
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
    setVisibleSecrets({})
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
      clearTest()
      setItems(updated.items)
      setEnvOnly(updated.env_only)
      setDraft(buildInitialDraft(updated.items))
      setVisibleSecrets({})
      showToast(`已保存 ${formatNumber(dirtyCount)} 项配置`, 'success')
    } catch (err) {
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
    const ocrKeys = [
      'ocr.provider',
      'ocr.api_base_url',
      'ocr.api_key',
      'ocr.model',
      'ocr.structured_mode',
    ]
    for (const key of ocrKeys) {
      if (fieldErrors[key]) {
        showToast(`请先修正：${fieldErrors[key]}`, 'warning')
        return
      }
    }

    const req: OCRTestRequest = {}
    const provider = String(draft.values['ocr.provider'] ?? '').trim()
    if (provider) req.provider = provider

    const apiBaseUrl = String(draft.values['ocr.api_base_url'] ?? '').trim()
    if (apiBaseUrl) req.api_base_url = apiBaseUrl

    const model = String(draft.values['ocr.model'] ?? '').trim()
    if (model) req.model = model

    const structuredMode = String(draft.values['ocr.structured_mode'] ?? '').trim()
    if (structuredMode) req.structured_mode = structuredMode

    const apiKey = String(draft.values['ocr.api_key'] ?? '').trim()
    if (draft.cleared['ocr.api_key']) {
      req.clear_api_key = true
    } else if (apiKey) {
      req.api_key = apiKey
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
    const rawValue = draft.values[item.key]
    const isCleared = Boolean(draft.cleared[item.key])
    const error = fieldErrors[item.key]
    const inputBorder = error
      ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-500/20'
      : 'border-slate-300 focus:border-blue-500 focus:ring-blue-500/20'

    // Secret field
    if (item.is_secret || item.value_type === 'secret') {
      const isVisible = Boolean(visibleSecrets[item.key])
      const placeholder = item.has_value ? String(item.value || '已配置') : '未配置'
      return (
        <div className="space-y-2">
          <div className="relative">
            <input
              id={item.key}
              type={isVisible ? 'text' : 'password'}
              value={String(rawValue ?? '')}
              disabled={isCleared || saving}
              autoComplete="new-password"
              placeholder={isCleared ? '保存后将清空已存密钥' : placeholder}
              onChange={(e) => handleValueChange(item.key, e.target.value)}
              className={`h-9 w-full rounded-md border bg-white pr-9 pl-3 text-sm text-slate-900 placeholder:text-slate-400 focus:ring-2 disabled:bg-slate-100 disabled:text-slate-400 ${inputBorder}`}
            />
            <button
              type="button"
              disabled={isCleared}
              onClick={() =>
                setVisibleSecrets((prev) => ({ ...prev, [item.key]: !prev[item.key] }))
              }
              aria-label={isVisible ? '隐藏密钥' : '显示密钥'}
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:opacity-40 cursor-pointer"
            >
              {isVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            <label className="inline-flex items-center gap-1.5 text-slate-600 select-none cursor-pointer">
              <input
                type="checkbox"
                checked={isCleared}
                disabled={saving}
                onChange={(e) => handleClearToggle(item, e.target.checked)}
                className="h-3.5 w-3.5 rounded-md border-slate-300 text-rose-600 focus:ring-rose-500/30"
              />
              <span>清空已存密钥</span>
            </label>
          </div>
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
          className={`h-9 w-full rounded-md border bg-white px-3 text-sm text-slate-900 focus:ring-2 disabled:bg-slate-100 disabled:text-slate-400 ${inputBorder}`}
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
        <div className="space-y-1">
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
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 tabular-nums">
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
        className={`h-9 w-full rounded-md border bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:ring-2 disabled:bg-slate-100 disabled:text-slate-400 ${inputBorder}`}
      />
    )
  }

  return (
    <div className="mx-auto max-w-5xl px-6 py-6">
      {/* Header & Top Action Bar */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-lg font-semibold text-slate-900">系统设置</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            onClick={() => handleDraftAction('reload')}
            disabled={loading || saving}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            重新加载
          </Button>
          {dirtyCount > 0 && (
            <Button variant="secondary" onClick={() => handleDraftAction('reset')} disabled={loading || saving}>
              <RotateCcw className="h-3.5 w-3.5" />
              放弃修改 ({formatNumber(dirtyCount)})
            </Button>
          )}
          <Button
            onClick={() => void handleSave()}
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
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
            <span>{conflictNotice}</span>
          </div>
          <Button size="xs" variant="danger-outline" disabled={loading || saving} onClick={() => handleDraftAction('reload')}>
            重新加载
          </Button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white py-20 text-sm text-slate-500">
          <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
          <span>加载中…</span>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-slate-200 bg-white">
          <EmptyState
            title="暂无可配置项"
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
            const groupItems = groupedItems[group.key] ?? []
            if (groupItems.length === 0) return null

            return (
              <section
                key={group.key}
                className="overflow-hidden rounded-lg border border-slate-200 bg-white"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/70 px-5 py-3.5">
                  <h2 className="text-sm font-semibold text-slate-900">{group.title}</h2>
                  {group.key === 'ocr' && (
                    <Button
                      variant="outline"
                      size="sm"
                      loading={testingOcr}
                      disabled={saving}
                      onClick={() => void handleTestOcr()}
                    >
                      测试连接
                    </Button>
                  )}
                </div>

                {/* OCR Test Result Card */}
                {group.key === 'ocr' && ocrTestResult && (
                  <div className="border-b border-slate-200 px-5 py-4">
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
                    const sourceMeta = SOURCE_META[item.source] ?? SOURCE_META.default
                    const error = fieldErrors[item.key]
                    const isCleared = Boolean(draft.cleared[item.key])
                    return (
                      <div
                        key={item.key}
                        className="grid grid-cols-1 gap-4 px-5 py-4 md:grid-cols-12 md:items-start"
                      >
                        <div className="md:col-span-6">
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
                          <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
                            {item.updated_at && (
                              <span className="tabular-nums">
                                最近更新：{formatDateTime(item.updated_at)}
                              </span>
                            )}
                            {!item.is_secret && item.source === 'db' && (
                              <label className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-700 select-none cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={isCleared}
                                  disabled={saving}
                                  onChange={(e) => handleClearToggle(item, e.target.checked)}
                                  className="h-3 w-3 rounded-md border-slate-300 text-amber-600 focus:ring-amber-500/30"
                                />
                                <span>取消自定义值</span>
                              </label>
                            )}
                          </div>
                        </div>

                        <div className="md:col-span-6">
                          {renderControl(item)}
                          {error && (
                            <p className="mt-1.5 text-xs text-rose-600">{error}</p>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            )
          })}

          {/* Bottom Save Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-5 py-3.5">
            <div className="text-xs text-slate-500">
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
            <div className="flex items-center gap-2">
              {dirtyCount > 0 && (
                <Button variant="secondary" onClick={() => handleDraftAction('reset')} disabled={loading || saving}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  放弃修改
                </Button>
              )}
              <Button
                onClick={() => void handleSave()}
                loading={saving}
                disabled={dirtyCount === 0 || errorCount > 0}
              >
                <Save className="h-3.5 w-3.5" />
                保存配置
              </Button>
            </div>
          </div>

          {/* Readonly Env-Only Settings Card */}
          <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50/70 px-5 py-3.5">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">环境变量</h2>
                <p className="text-xs text-slate-500">以下配置只能通过服务器环境变量修改。</p>
              </div>
              <Badge tone="slate">只读</Badge>
            </div>

            {envOnly.length === 0 ? (
              <div className="px-5 py-6 text-center text-xs text-slate-400">暂无只读部署变量</div>
            ) : (
              <div className="divide-y divide-slate-100">
                {envOnly.map((envItem) => (
                  <div
                    key={envItem.key}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
                  >
                    <div className="min-w-0">
                      <span title={envItem.key} className="text-sm font-medium text-slate-800">
                        {envItem.label}
                      </span>
                      <p className="mt-0.5 text-xs text-slate-500">{envItem.description}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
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
    </div>
  )
}
