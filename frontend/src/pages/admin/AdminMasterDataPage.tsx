import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Coins,
  Download,
  Loader2,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
  Users,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { masterDataApi } from '../../api/endpoints'
import type {
  Employee,
  MasterDataImportResult,
  PieceRate,
  ProcessType,
  SpecVocabulary,
  VocabCategory,
  VocabType,
} from '../../api/types'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { formatDateTime, formatNumber } from '../../utils/format'

type TabKey = 'employees' | 'piece_rates' | 'vocabularies'

const PROCESS_LABELS: Record<ProcessType, { label: string; tone: 'blue' | 'emerald' | 'violet' }> = {
  main: { label: '主加工', tone: 'blue' },
  chemao: { label: '车毛', tone: 'emerald' },
  chengmao: { label: '称毛', tone: 'violet' },
}

const VOCAB_TYPE_LABELS: Record<VocabType, { label: string; tone: 'blue' | 'amber' }> = {
  hint_term: { label: '提示词', tone: 'blue' },
  alias_rule: { label: '别名规则', tone: 'amber' },
}

const CATEGORY_LABELS: Record<VocabCategory, string> = {
  product: '品名',
  craft: '工艺',
  unit: '单位',
  process: '工序',
}

const CSV_TEMPLATES: Record<TabKey, { filename: string; content: string }> = {
  employees: {
    filename: 'employees_template.csv',
    content: [
      'emp_code,name,workshop,is_active',
      '506,张秀兰,毛条车间,true',
      '514,李桂芳,毛条车间,true',
    ].join('\n'),
  },
  piece_rates: {
    filename: 'piece_rates_template.csv',
    content: [
      'product_key,process_type,unit_price,workshop,remark,is_active',
      '撕片,main,2.30,毛条车间,主加工标准单价,true',
      '撕片,chemao,0.57,,通用车毛单价,true',
      '撕片,chengmao,0.07,,通用称毛单价,true',
    ].join('\n'),
  },
  vocabularies: {
    filename: 'vocabularies_template.csv',
    content: [
      'vocab_type,category,raw_pattern,canonical_value,priority,is_active',
      'hint_term,product,全绒,,100,true',
      'alias_rule,product,52克/2码 净毛34克 车3道,撕片,100,true',
    ].join('\n'),
  },
}

function downloadCsvTemplate(tab: TabKey) {
  const tpl = CSV_TEMPLATES[tab]
  const blob = new Blob([`\uFEFF${tpl.content}\n`], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = tpl.filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function AdminMasterDataPage() {
  const { showToast } = useToast()

  const [activeTab, setActiveTab] = useState<TabKey>('employees')
  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')

  // Tab-specific filters
  const [empActiveFilter, setEmpActiveFilter] = useState<'all' | 'active' | 'inactive'>('all')
  const [rateProcessFilter, setRateProcessFilter] = useState<ProcessType | ''>('')
  const [vocabTypeFilter, setVocabTypeFilter] = useState<VocabType | ''>('')
  const [vocabCategoryFilter, setVocabCategoryFilter] = useState<VocabCategory | ''>('')

  // Data lists
  const [loading, setLoading] = useState(true)
  const [employees, setEmployees] = useState<Employee[]>([])
  const [pieceRates, setPieceRates] = useState<PieceRate[]>([])
  const [vocabularies, setVocabularies] = useState<SpecVocabulary[]>([])

  // Import state
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState<MasterDataImportResult | null>(null)

  // Modal state
  const [saving, setSaving] = useState(false)
  const [togglingId, setTogglingId] = useState<number | null>(null)

  // Employee modal
  const [empModalOpen, setEmpModalOpen] = useState(false)
  const [editingEmp, setEditingEmp] = useState<Employee | null>(null)
  const [empCode, setEmpCode] = useState('')
  const [empName, setEmpName] = useState('')
  const [empWorkshop, setEmpWorkshop] = useState('毛条车间')
  const [empActive, setEmpActive] = useState(true)

  // PieceRate modal
  const [rateModalOpen, setRateModalOpen] = useState(false)
  const [editingRate, setEditingRate] = useState<PieceRate | null>(null)
  const [rateProductKey, setRateProductKey] = useState('')
  const [rateProcessType, setRateProcessType] = useState<ProcessType>('main')
  const [rateUnitPrice, setRateUnitPrice] = useState('')
  const [rateWorkshop, setRateWorkshop] = useState('')
  const [rateRemark, setRateRemark] = useState('')
  const [rateActive, setRateActive] = useState(true)

  // Vocabulary modal
  const [vocabModalOpen, setVocabModalOpen] = useState(false)
  const [editingVocab, setEditingVocab] = useState<SpecVocabulary | null>(null)
  const [vocabType, setVocabType] = useState<VocabType>('hint_term')
  const [vocabCategory, setVocabCategory] = useState<VocabCategory>('product')
  const [vocabRawPattern, setVocabRawPattern] = useState('')
  const [vocabCanonical, setVocabCanonical] = useState('')
  const [vocabPriority, setVocabPriority] = useState('100')
  const [vocabActive, setVocabActive] = useState(true)

  // Delete confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<{
    tab: TabKey
    id: number
    label: string
  } | null>(null)
  const [deleting, setDeleting] = useState(false)

  // Debounce keyword
  useEffect(() => {
    const t = window.setTimeout(() => {
      setKeyword(keywordInput.trim())
    }, 250)
    return () => window.clearTimeout(t)
  }, [keywordInput])

  const loadData = useCallback(async () => {
    setLoading(true)
    try {
      if (activeTab === 'employees') {
        const list = await masterDataApi.employees.list({
          keyword: keyword || undefined,
          is_active:
            empActiveFilter === 'all' ? undefined : empActiveFilter === 'active',
        })
        setEmployees(list)
      } else if (activeTab === 'piece_rates') {
        const list = await masterDataApi.pieceRates.list({
          keyword: keyword || undefined,
          process_type: rateProcessFilter || undefined,
        })
        setPieceRates(list)
      } else {
        const list = await masterDataApi.vocabularies.list({
          keyword: keyword || undefined,
          vocab_type: vocabTypeFilter || undefined,
          category: vocabCategoryFilter || undefined,
        })
        setVocabularies(list)
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '加载主数据失败', 'error')
    } finally {
      setLoading(false)
    }
  }, [
    activeTab,
    keyword,
    empActiveFilter,
    rateProcessFilter,
    vocabTypeFilter,
    vocabCategoryFilter,
    showToast,
  ])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const handleSwitchTab = (tab: TabKey) => {
    if (tab === activeTab) return
    setActiveTab(tab)
    setKeywordInput('')
    setKeyword('')
  }

  // ===== Open Create / Edit Modals =====
  const openCreateModal = () => {
    if (activeTab === 'employees') {
      setEditingEmp(null)
      setEmpCode('')
      setEmpName('')
      setEmpWorkshop('毛条车间')
      setEmpActive(true)
      setEmpModalOpen(true)
    } else if (activeTab === 'piece_rates') {
      setEditingRate(null)
      setRateProductKey('')
      setRateProcessType('main')
      setRateUnitPrice('')
      setRateWorkshop('')
      setRateRemark('')
      setRateActive(true)
      setRateModalOpen(true)
    } else {
      setEditingVocab(null)
      setVocabType('hint_term')
      setVocabCategory('product')
      setVocabRawPattern('')
      setVocabCanonical('')
      setVocabPriority('100')
      setVocabActive(true)
      setVocabModalOpen(true)
    }
  }

  const openEditEmployee = (emp: Employee) => {
    setEditingEmp(emp)
    setEmpCode(emp.emp_code)
    setEmpName(emp.name)
    setEmpWorkshop(emp.workshop || '')
    setEmpActive(emp.is_active)
    setEmpModalOpen(true)
  }

  const openEditPieceRate = (rate: PieceRate) => {
    setEditingRate(rate)
    setRateProductKey(rate.product_key)
    setRateProcessType(rate.process_type)
    setRateUnitPrice(String(rate.unit_price))
    setRateWorkshop(rate.workshop || '')
    setRateRemark(rate.remark || '')
    setRateActive(rate.is_active)
    setRateModalOpen(true)
  }

  const openEditVocab = (vocab: SpecVocabulary) => {
    setEditingVocab(vocab)
    setVocabType(vocab.vocab_type)
    setVocabCategory(vocab.category)
    setVocabRawPattern(vocab.raw_pattern)
    setVocabCanonical(vocab.canonical_value || '')
    setVocabPriority(String(vocab.priority))
    setVocabActive(vocab.is_active)
    setVocabModalOpen(true)
  }

  // ===== Save Handlers =====
  const handleSaveEmployee = async (e: FormEvent) => {
    e.preventDefault()
    if (!empCode.trim() || !empName.trim()) {
      showToast('工号和姓名不能为空', 'warning')
      return
    }
    setSaving(true)
    try {
      const payload = {
        emp_code: empCode.trim(),
        name: empName.trim(),
        workshop: empWorkshop.trim() || '毛条车间',
        is_active: empActive,
      }
      if (editingEmp) {
        await masterDataApi.employees.update(editingEmp.id, payload)
        showToast('员工信息已更新', 'success')
      } else {
        await masterDataApi.employees.create(payload)
        showToast('已新增员工记录', 'success')
      }
      setEmpModalOpen(false)
      void loadData()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleSavePieceRate = async (e: FormEvent) => {
    e.preventDefault()
    const priceNum = Number(rateUnitPrice)
    if (!rateProductKey.trim()) {
      showToast('品名/规格不能为空', 'warning')
      return
    }
    if (!Number.isFinite(priceNum) || priceNum <= 0) {
      showToast('单价必须为大于 0 的数字', 'warning')
      return
    }
    setSaving(true)
    try {
      const payload = {
        product_key: rateProductKey.trim(),
        process_type: rateProcessType,
        unit_price: priceNum,
        workshop: rateWorkshop.trim(),
        remark: rateRemark.trim() || null,
        is_active: rateActive,
      }
      if (editingRate) {
        await masterDataApi.pieceRates.update(editingRate.id, payload)
        showToast('工价记录已更新', 'success')
      } else {
        await masterDataApi.pieceRates.create(payload)
        showToast('已新增工价记录', 'success')
      }
      setRateModalOpen(false)
      void loadData()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleSaveVocab = async (e: FormEvent) => {
    e.preventDefault()
    if (!vocabRawPattern.trim()) {
      showToast('匹配原文/词条不能为空', 'warning')
      return
    }
    if (vocabType === 'alias_rule' && !vocabCanonical.trim()) {
      showToast('别名规则必须填写规范值', 'warning')
      return
    }
    const prio = Number.parseInt(vocabPriority, 10)
    if (!Number.isFinite(prio)) {
      showToast('优先级必须为整数', 'warning')
      return
    }
    setSaving(true)
    try {
      const payload = {
        vocab_type: vocabType,
        category: vocabCategory,
        raw_pattern: vocabRawPattern.trim(),
        canonical_value: vocabType === 'alias_rule' ? vocabCanonical.trim() : (vocabCanonical.trim() || null),
        priority: prio,
        is_active: vocabActive,
      }
      if (editingVocab) {
        await masterDataApi.vocabularies.update(editingVocab.id, payload)
        showToast('词表记录已更新', 'success')
      } else {
        await masterDataApi.vocabularies.create(payload)
        showToast('已新增词表记录', 'success')
      }
      setVocabModalOpen(false)
      void loadData()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  // ===== Inline Toggle Active =====
  const handleToggleActive = async (tab: TabKey, id: number, currentActive: boolean) => {
    setTogglingId(id)
    try {
      const nextActive = !currentActive
      if (tab === 'employees') {
        const updated = await masterDataApi.employees.update(id, { is_active: nextActive })
        setEmployees((prev) => prev.map((r) => (r.id === id ? updated : r)))
      } else if (tab === 'piece_rates') {
        const updated = await masterDataApi.pieceRates.update(id, { is_active: nextActive })
        setPieceRates((prev) => prev.map((r) => (r.id === id ? updated : r)))
      } else {
        const updated = await masterDataApi.vocabularies.update(id, { is_active: nextActive })
        setVocabularies((prev) => prev.map((r) => (r.id === id ? updated : r)))
      }
      showToast(nextActive ? '已启用' : '已停用', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '状态切换失败', 'error')
    } finally {
      setTogglingId(null)
    }
  }

  // ===== Delete Handler =====
  const handleConfirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      if (deleteTarget.tab === 'employees') {
        await masterDataApi.employees.remove(deleteTarget.id)
      } else if (deleteTarget.tab === 'piece_rates') {
        await masterDataApi.pieceRates.remove(deleteTarget.id)
      } else {
        await masterDataApi.vocabularies.remove(deleteTarget.id)
      }
      showToast('已删除记录', 'success')
      setDeleteTarget(null)
      void loadData()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '删除失败', 'error')
    } finally {
      setDeleting(false)
    }
  }

  // ===== Bulk Import Handler =====
  const handleImportFile = async (file: File) => {
    setImporting(true)
    try {
      let res: MasterDataImportResult
      if (activeTab === 'employees') {
        res = await masterDataApi.employees.import(file)
      } else if (activeTab === 'piece_rates') {
        res = await masterDataApi.pieceRates.import(file)
      } else {
        res = await masterDataApi.vocabularies.import(file)
      }
      setImportResult(res)
      void loadData()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '批量导入失败', 'error')
    } finally {
      setImporting(false)
    }
  }

  const tabs: { key: TabKey; label: string; icon: typeof Users }[] = [
    { key: 'employees', label: '员工花名册', icon: Users },
    { key: 'piece_rates', label: '工价库', icon: Coins },
    { key: 'vocabularies', label: '规格词表与别名', icon: BookOpen },
  ]

  const searchPlaceholder =
    activeTab === 'employees'
      ? '搜工号 / 姓名 / 车间'
      : activeTab === 'piece_rates'
        ? '搜品名 / 车间 / 备注'
        : '搜原文词条 / 规范值'

  return (
    <div className="mx-auto max-w-7xl px-6 py-6">
      {/* Header */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">主数据管理</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            维护员工花名册、标准工价库与规格词表，OCR 提取与校验引擎将自动应用最新启用配置。
          </p>
        </div>
      </div>

      {/* Tabs */}
      <div className="mb-4 flex items-center gap-1 border-b border-slate-200">
        {tabs.map((tab) => {
          const Icon = tab.icon
          const active = activeTab === tab.key
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => handleSwitchTab(tab.key)}
              className={`relative flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                active ? 'text-blue-600' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="h-4 w-4" />
              <span>{tab.label}</span>
              {active && <span className="absolute right-0 bottom-0 left-0 h-0.5 bg-blue-600" />}
            </button>
          )
        })}
      </div>

      {/* Toolbar */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={keywordInput}
              onChange={(e) => setKeywordInput(e.target.value)}
              placeholder={searchPlaceholder}
              className="h-8 w-56 rounded-lg border border-slate-200 pr-2.5 pl-8 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
            />
          </div>

          {activeTab === 'employees' && (
            <select
              value={empActiveFilter}
              onChange={(e) => setEmpActiveFilter(e.target.value as 'all' | 'active' | 'inactive')}
              aria-label="状态筛选"
              className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
            >
              <option value="all">全部状态</option>
              <option value="active">仅已启用</option>
              <option value="inactive">仅已停用</option>
            </select>
          )}

          {activeTab === 'piece_rates' && (
            <select
              value={rateProcessFilter}
              onChange={(e) => setRateProcessFilter(e.target.value as ProcessType | '')}
              aria-label="工序筛选"
              className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
            >
              <option value="">全部工序</option>
              <option value="main">主加工</option>
              <option value="chemao">车毛</option>
              <option value="chengmao">称毛</option>
            </select>
          )}

          {activeTab === 'vocabularies' && (
            <>
              <select
                value={vocabTypeFilter}
                onChange={(e) => setVocabTypeFilter(e.target.value as VocabType | '')}
                aria-label="词条类型筛选"
                className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
              >
                <option value="">全部类型</option>
                <option value="hint_term">提示词 (hint_term)</option>
                <option value="alias_rule">别名规则 (alias_rule)</option>
              </select>
              <select
                value={vocabCategoryFilter}
                onChange={(e) => setVocabCategoryFilter(e.target.value as VocabCategory | '')}
                aria-label="分类筛选"
                className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
              >
                <option value="">全部分类</option>
                <option value="product">品名</option>
                <option value="craft">工艺</option>
                <option value="unit">单位</option>
                <option value="process">工序</option>
              </select>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.xlsx"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void handleImportFile(file)
              e.target.value = ''
            }}
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => downloadCsvTemplate(activeTab)}
            title="下载 UTF-8 CSV 导入模板"
          >
            <Download className="h-3.5 w-3.5" />
            下载模板 (.csv)
          </Button>
          <Button
            variant="outline"
            size="sm"
            loading={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5" />
            批量导入 (.csv/.xlsx)
          </Button>
          <Button variant="primary" size="sm" onClick={openCreateModal}>
            <Plus className="h-3.5 w-3.5" />
            新增
          </Button>
        </div>
      </div>

      {/* Table Container */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中...</span>
          </div>
        ) : activeTab === 'employees' ? (
          employees.length === 0 ? (
            <EmptyState
              icon={<Users className="h-6 w-6" />}
              title="暂无员工记录"
              description="可点击右上角「新增」或通过 Excel/CSV 批量导入花名册。"
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[700px] border-collapse text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <tr>
                    <th className="px-4 py-3">工号</th>
                    <th className="px-4 py-3">姓名</th>
                    <th className="px-4 py-3">车间</th>
                    <th className="px-4 py-3">状态</th>
                    <th className="px-4 py-3">更新时间</th>
                    <th className="px-4 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {employees.map((emp) => (
                    <tr key={emp.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-semibold text-slate-900 tabular-nums">
                        {emp.emp_code}
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-800">{emp.name}</td>
                      <td className="px-4 py-3 text-slate-600">{emp.workshop || '—'}</td>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          disabled={togglingId === emp.id}
                          onClick={() => void handleToggleActive('employees', emp.id, emp.is_active)}
                          title="点击切换启停状态"
                          className="cursor-pointer disabled:opacity-50"
                        >
                          <Badge tone={emp.is_active ? 'emerald' : 'slate'}>
                            {emp.is_active ? '已启用' : '已停用'}
                          </Badge>
                        </button>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500 tabular-nums">
                        {formatDateTime(emp.updated_at)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button size="xs" variant="outline" onClick={() => openEditEmployee(emp)}>
                            <Pencil className="h-3 w-3" />
                            编辑
                          </Button>
                          <Button
                            size="xs"
                            variant="danger-outline"
                            onClick={() =>
                              setDeleteTarget({
                                tab: 'employees',
                                id: emp.id,
                                label: `员工 ${emp.emp_code} (${emp.name})`,
                              })
                            }
                          >
                            <Trash2 className="h-3 w-3" />
                            删除
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : activeTab === 'piece_rates' ? (
          pieceRates.length === 0 ? (
            <EmptyState
              icon={<Coins className="h-6 w-6" />}
              title="暂无工价记录"
              description="可新增标准工价或批量导入，校验引擎将自动比对图面单价与工价库差异。"
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] border-collapse text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <tr>
                    <th className="px-4 py-3">品名 / 规格</th>
                    <th className="px-4 py-3">工序</th>
                    <th className="px-4 py-3 text-right">标准单价</th>
                    <th className="px-4 py-3">适用车间</th>
                    <th className="px-4 py-3">备注</th>
                    <th className="px-4 py-3">状态</th>
                    <th className="px-4 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pieceRates.map((rate) => {
                    const procMeta = PROCESS_LABELS[rate.process_type] || PROCESS_LABELS.main
                    return (
                      <tr key={rate.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 font-medium text-slate-900">{rate.product_key}</td>
                        <td className="px-4 py-3">
                          <Badge tone={procMeta.tone}>{procMeta.label}</Badge>
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-blue-700 tabular-nums">
                          ¥{formatNumber(rate.unit_price)}
                        </td>
                        <td className="px-4 py-3 text-slate-600">
                          {rate.workshop ? rate.workshop : <span className="text-slate-400">通用（不限）</span>}
                        </td>
                        <td className="max-w-[200px] truncate px-4 py-3 text-xs text-slate-500" title={rate.remark || undefined}>
                          {rate.remark || '—'}
                        </td>
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            disabled={togglingId === rate.id}
                            onClick={() => void handleToggleActive('piece_rates', rate.id, rate.is_active)}
                            title="点击切换启停状态"
                            className="cursor-pointer disabled:opacity-50"
                          >
                            <Badge tone={rate.is_active ? 'emerald' : 'slate'}>
                              {rate.is_active ? '已启用' : '已停用'}
                            </Badge>
                          </button>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button size="xs" variant="outline" onClick={() => openEditPieceRate(rate)}>
                              <Pencil className="h-3 w-3" />
                              编辑
                            </Button>
                            <Button
                              size="xs"
                              variant="danger-outline"
                              onClick={() =>
                                setDeleteTarget({
                                  tab: 'piece_rates',
                                  id: rate.id,
                                  label: `工价「${rate.product_key} / ${procMeta.label}」`,
                                })
                              }
                            >
                              <Trash2 className="h-3 w-3" />
                              删除
                            </Button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : vocabularies.length === 0 ? (
          <EmptyState
            icon={<BookOpen className="h-6 w-6" />}
            title="暂无规格词表记录"
            description="维护高频识别提示词 (hint_term) 及规格别名映射规则 (alias_rule)。"
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[840px] border-collapse text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <tr>
                  <th className="px-4 py-3">词条类型</th>
                  <th className="px-4 py-3">分类</th>
                  <th className="px-4 py-3">匹配原文 / 词条</th>
                  <th className="px-4 py-3">规范值</th>
                  <th className="px-4 py-3 text-right">优先级</th>
                  <th className="px-4 py-3">状态</th>
                  <th className="px-4 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {vocabularies.map((v) => {
                  const typeMeta = VOCAB_TYPE_LABELS[v.vocab_type] || VOCAB_TYPE_LABELS.hint_term
                  return (
                    <tr key={v.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <Badge tone={typeMeta.tone}>{typeMeta.label}</Badge>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {CATEGORY_LABELS[v.category] || v.category}
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-900">{v.raw_pattern}</td>
                      <td className="px-4 py-3 text-slate-700">
                        {v.canonical_value || <span className="text-slate-300">—</span>}
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-slate-600 tabular-nums">
                        {v.priority}
                      </td>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          disabled={togglingId === v.id}
                          onClick={() => void handleToggleActive('vocabularies', v.id, v.is_active)}
                          title="点击切换启停状态"
                          className="cursor-pointer disabled:opacity-50"
                        >
                          <Badge tone={v.is_active ? 'emerald' : 'slate'}>
                            {v.is_active ? '已启用' : '已停用'}
                          </Badge>
                        </button>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button size="xs" variant="outline" onClick={() => openEditVocab(v)}>
                            <Pencil className="h-3 w-3" />
                            编辑
                          </Button>
                          <Button
                            size="xs"
                            variant="danger-outline"
                            onClick={() =>
                              setDeleteTarget({
                                tab: 'vocabularies',
                                id: v.id,
                                label: `词条「${v.raw_pattern}」`,
                              })
                            }
                          >
                            <Trash2 className="h-3 w-3" />
                            删除
                          </Button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Employee Create/Edit Modal */}
      <Modal
        open={empModalOpen}
        onClose={() => !saving && setEmpModalOpen(false)}
        title={editingEmp ? '编辑员工' : '新增员工'}
        footer={
          <>
            <Button variant="outline" onClick={() => setEmpModalOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button type="submit" form="emp-form" loading={saving}>
              保存
            </Button>
          </>
        }
      >
        <form id="emp-form" onSubmit={handleSaveEmployee} className="space-y-3.5">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">工号 *</label>
            <input
              type="text"
              value={empCode}
              onChange={(e) => setEmpCode(e.target.value)}
              placeholder="如 506"
              required
              autoFocus
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm tabular-nums focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">姓名 *</label>
            <input
              type="text"
              value={empName}
              onChange={(e) => setEmpName(e.target.value)}
              placeholder="员工姓名"
              required
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">车间</label>
            <input
              type="text"
              value={empWorkshop}
              onChange={(e) => setEmpWorkshop(e.target.value)}
              placeholder="默认：毛条车间"
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={empActive}
              onChange={(e) => setEmpActive(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>启用（参与 OCR 自动带出姓名）</span>
          </label>
        </form>
      </Modal>

      {/* PieceRate Create/Edit Modal */}
      <Modal
        open={rateModalOpen}
        onClose={() => !saving && setRateModalOpen(false)}
        title={editingRate ? '编辑工价' : '新增工价'}
        footer={
          <>
            <Button variant="outline" onClick={() => setRateModalOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button type="submit" form="rate-form" loading={saving}>
              保存
            </Button>
          </>
        }
      >
        <form id="rate-form" onSubmit={handleSavePieceRate} className="space-y-3.5">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">品名 / 规格 *</label>
            <input
              type="text"
              value={rateProductKey}
              onChange={(e) => setRateProductKey(e.target.value)}
              placeholder="如 撕片 / 半绒18克加车好1条鸵鸟毛"
              required
              autoFocus
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">工序类型 *</label>
              <select
                value={rateProcessType}
                onChange={(e) => setRateProcessType(e.target.value as ProcessType)}
                className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              >
                <option value="main">主加工 (main)</option>
                <option value="chemao">车毛 (chemao)</option>
                <option value="chengmao">称毛 (chengmao)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">标准单价 (元) *</label>
              <input
                type="number"
                step="0.0001"
                min="0.0001"
                value={rateUnitPrice}
                onChange={(e) => setRateUnitPrice(e.target.value)}
                placeholder="如 2.30"
                required
                className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm tabular-nums focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">适用车间（留空表示通用）</label>
            <input
              type="text"
              value={rateWorkshop}
              onChange={(e) => setRateWorkshop(e.target.value)}
              placeholder="留空则适用于所有车间"
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">备注</label>
            <input
              type="text"
              value={rateRemark}
              onChange={(e) => setRateRemark(e.target.value)}
              placeholder="选填说明"
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={rateActive}
              onChange={(e) => setRateActive(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>启用（参与单价复核与冲突提醒）</span>
          </label>
        </form>
      </Modal>

      {/* Vocabulary Create/Edit Modal */}
      <Modal
        open={vocabModalOpen}
        onClose={() => !saving && setVocabModalOpen(false)}
        title={editingVocab ? '编辑词表词条' : '新增词表词条'}
        footer={
          <>
            <Button variant="outline" onClick={() => setVocabModalOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button type="submit" form="vocab-form" loading={saving}>
              保存
            </Button>
          </>
        }
      >
        <form id="vocab-form" onSubmit={handleSaveVocab} className="space-y-3.5">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">词条类型 *</label>
              <select
                value={vocabType}
                onChange={(e) => setVocabType(e.target.value as VocabType)}
                className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              >
                <option value="hint_term">提示词 (hint_term)</option>
                <option value="alias_rule">别名规则 (alias_rule)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">分类 *</label>
              <select
                value={vocabCategory}
                onChange={(e) => setVocabCategory(e.target.value as VocabCategory)}
                className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              >
                <option value="product">品名 (product)</option>
                <option value="craft">工艺 (craft)</option>
                <option value="unit">单位 (unit)</option>
                <option value="process">工序 (process)</option>
              </select>
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">匹配原文 / 词条 *</label>
            <input
              type="text"
              value={vocabRawPattern}
              onChange={(e) => setVocabRawPattern(e.target.value)}
              placeholder={vocabType === 'hint_term' ? '如 全绒 / 针脚加密' : '如 52克/2码 净毛34克 车3道'}
              required
              autoFocus
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">
              规范值 {vocabType === 'alias_rule' ? '*' : '（提示词可留空）'}
            </label>
            <input
              type="text"
              value={vocabCanonical}
              onChange={(e) => setVocabCanonical(e.target.value)}
              placeholder={vocabType === 'alias_rule' ? '如 撕片' : '选填'}
              required={vocabType === 'alias_rule'}
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">优先级（越大越优先匹配）</label>
            <input
              type="number"
              step="1"
              value={vocabPriority}
              onChange={(e) => setVocabPriority(e.target.value)}
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm tabular-nums focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={vocabActive}
              onChange={(e) => setVocabActive(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>启用</span>
          </label>
        </form>
      </Modal>

      {/* Delete Confirm Modal */}
      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => !deleting && setDeleteTarget(null)}
        title="确认删除"
        footer={
          <>
            <Button variant="outline" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              取消
            </Button>
            <Button variant="danger" onClick={handleConfirmDelete} loading={deleting}>
              确认删除
            </Button>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-slate-600">
          确定永久删除 <strong className="font-semibold text-slate-900">{deleteTarget?.label}</strong> 吗？此操作不可撤销。
        </p>
      </Modal>

      {/* Import Result Summary Modal */}
      <Modal
        open={Boolean(importResult)}
        onClose={() => setImportResult(null)}
        title="批量导入结果"
        maxWidthClass="max-w-lg"
        footer={
          <Button variant="primary" onClick={() => setImportResult(null)}>
            知道了
          </Button>
        }
      >
        {importResult && (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-3 text-center">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
                <p className="text-xs text-emerald-700">新增</p>
                <p className="mt-1 text-xl font-semibold text-emerald-800 tabular-nums">
                  {importResult.created}
                </p>
              </div>
              <div className="rounded-lg border border-blue-200 bg-blue-50 p-3">
                <p className="text-xs text-blue-700">更新</p>
                <p className="mt-1 text-xl font-semibold text-blue-800 tabular-nums">
                  {importResult.updated}
                </p>
              </div>
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-xs text-amber-700">跳过</p>
                <p className="mt-1 text-xl font-semibold text-amber-800 tabular-nums">
                  {importResult.skipped}
                </p>
              </div>
            </div>

            {importResult.errors.length === 0 ? (
              <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 text-xs text-emerald-800">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                <span>全部数据已成功处理，无格式错误。</span>
              </div>
            ) : (
              <div className="rounded-lg border border-rose-200 bg-rose-50/70 p-3 text-xs text-rose-900">
                <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-rose-800">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
                  <span>以下 {importResult.errors.length} 行未能导入：</span>
                </div>
                <ul className="max-h-44 list-disc space-y-1 overflow-y-auto pl-4 text-rose-800">
                  {importResult.errors.map((err, idx) => (
                    <li key={idx}>{err}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  )
}
