import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  FileSpreadsheet,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { financeApi, masterDataApi } from '../../api/endpoints'
import type {
  Employee,
  ExportFormat,
  ImportRowResult,
  MasterDataImportResult,
  PieceRate,
  ProcessType,
  SpecVocabulary,
  VocabCategory,
  VocabType,
} from '../../api/types'
import { PageFrame } from '../../components/layout/PageFrame'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { SortableTh } from '../../components/ui/SortableTh'
import { useToast } from '../../components/ui/Toast'
import { testAliasRule } from '../../utils/aliasRuleTester'
import { EMPTY, formatDateTime, formatNumber, formatUnitPrice } from '../../utils/format'

type TabKey = 'employees' | 'piece_rates' | 'vocabularies'
type SortOrder = 'asc' | 'desc'

// The first key in each tab is its default sort.
const SORT_KEYS: Record<TabKey, string[]> = {
  employees: ['emp_code', 'name', 'workshop', 'updated_at'],
  piece_rates: ['product_key', 'process_type', 'unit_price', 'updated_at'],
  vocabularies: ['priority', 'vocab_type', 'raw_pattern'],
}

function defaultOrder(key: string): SortOrder {
  return key === 'priority' || key === 'updated_at' ? 'desc' : 'asc'
}

const ROW_ACTIONS = {
  enable: { label: '启用', message: '新工单将可使用这条资料。' },
  disable: { label: '停用', message: '新工单将不再使用这条资料。' },
  delete: { label: '删除', message: '记录将无法恢复，已被工单引用的记录不能删除。' },
}

const PROCESS_LABELS: Record<ProcessType, { label: string; tone: 'blue' | 'emerald' | 'violet' }> = {
  main: { label: '主加工', tone: 'blue' },
  chemao: { label: '车毛', tone: 'emerald' },
  chengmao: { label: '称毛', tone: 'violet' },
}

const VOCAB_TYPE_LABELS: Record<VocabType, { label: string; tone: 'blue' | 'amber' }> = {
  hint_term: { label: '识别提示词', tone: 'blue' },
  alias_rule: { label: '别名规则', tone: 'amber' },
}

const CATEGORY_LABELS: Record<VocabCategory, string> = {
  product: '品名',
  craft: '工艺',
  unit: '单位',
  process: '工序',
}

const IMPORT_ACTION_LABELS: Record<
  ImportRowResult['action'],
  { label: string; tone: 'emerald' | 'blue' | 'amber' | 'rose' }
> = {
  create: { label: '新增', tone: 'emerald' },
  update: { label: '更新', tone: 'blue' },
  skip: { label: '跳过', tone: 'amber' },
  error: { label: '错误', tone: 'rose' },
}

const PAGE_SIZE = 20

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

function downloadCsv({ filename, content }: { filename: string; content: string }) {
  const blob = new Blob([`\uFEFF${content}\n`], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function downloadImportErrors(rows: ImportRowResult[]) {
  const cell = (value: string) => {
    const safe = /^\s*[=+@-]/.test(value) ? `'${value}` : value
    return `"${safe.replace(/"/g, '""')}"`
  }
  downloadCsv({
    filename: '导入错误行.csv',
    content: ['行号,标识,错误原因', ...rows.map(r => `${r.row},${cell(r.key)},${cell(r.message)}`)].join('\r\n'),
  })
}

const RATE_PRIORITY = '匹配优先级：车间专用工价 > 通用工价（留空）'

export function AdminMasterDataPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const tabParam = searchParams.get('tab')
  const activeTab = tabParam === 'piece_rates' || tabParam === 'vocabularies' ? tabParam : 'employees'
  const keys = SORT_KEYS[activeTab]
  const sortParam = searchParams.get('sort')
  const orderParam = searchParams.get('order')
  const sort = sortParam && keys.includes(sortParam) ? sortParam : keys[0]
  const order = sort === sortParam && (orderParam === 'desc' || orderParam === 'asc')
    ? orderParam
    : defaultOrder(sort)

  const setSort = (tab: TabKey, key: string, direction: SortOrder) => {
    const params = new URLSearchParams(searchParams)
    params.set('tab', tab)
    params.set('sort', key)
    params.set('order', direction)
    setSearchParams(params)
  }

  // Keying by tab resets all tab-specific filters on clicks and browser history navigation.
  return <MasterDataTab key={activeTab} activeTab={activeTab} sort={sort} order={order} setSort={setSort} />
}

function MasterDataTab({ activeTab, sort, order, setSort }: {
  activeTab: TabKey
  sort: string
  order: SortOrder
  setSort: (tab: TabKey, key: string, order: SortOrder) => void
}) {
  const { showToast } = useToast()

  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')

  const api = masterDataApi[activeTab === 'piece_rates' ? 'pieceRates' : activeTab]
  const [workshopFilter, setWorkshopFilter] = useState('')
  const [employeeWorkshops, setEmployeeWorkshops] = useState<string[]>([])
  const [loadFailed, setLoadFailed] = useState(false)

  // Filters & pagination
  const [activeFilter, setActiveFilter] = useState<'all' | 'active' | 'inactive'>('all')
  const [rateProcessFilter, setRateProcessFilter] = useState<ProcessType | ''>('')
  const [vocabTypeFilter, setVocabTypeFilter] = useState<VocabType | ''>('')
  const [vocabCategoryFilter, setVocabCategoryFilter] = useState<VocabCategory | ''>('')
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)

  // Data lists
  const reqSeq = useRef(0)
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [employees, setEmployees] = useState<Employee[]>([])
  const [pieceRates, setPieceRates] = useState<PieceRate[]>([])
  const [vocabularies, setVocabularies] = useState<SpecVocabulary[]>([])

  const workshops = new Set([...employeeWorkshops, ...employees.map(e => e.workshop), ...pieceRates.map(r => r.workshop)].filter(Boolean))

  useEffect(() => {
    if (activeTab === 'vocabularies') return
    let cancelled = false
    financeApi.listActiveEmployees().then(rows => {
      if (!cancelled) setEmployeeWorkshops([...new Set(rows.map(row => row.workshop).filter(Boolean))])
    }).catch(() => {
      if (!cancelled) showToast('车间联想列表加载失败，仍可手动输入', 'warning')
    })
    return () => { cancelled = true }
  }, [activeTab, revision, showToast])

  // Import & Export state
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [confirmingImport, setConfirmingImport] = useState(false)
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null)
  const [importPreview, setImportPreview] = useState<MasterDataImportResult | null>(null)
  const [previewFilter, setPreviewFilter] = useState('all')
  const errorRows = importPreview?.rows.filter(r => r.action === 'error') ?? []
  const validCount = importPreview ? importPreview.created + importPreview.updated : 0
  const previewRows = importPreview?.rows.filter(r => previewFilter === 'all' || r.action === previewFilter) ?? []
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null)

  // Modal state
  const [saving, setSaving] = useState(false)

  // Employee modal
  const [empModalOpen, setEmpModalOpen] = useState(false)
  const [editingEmp, setEditingEmp] = useState<Employee | null>(null)
  const [empCode, setEmpCode] = useState('')
  const [empName, setEmpName] = useState('')
  const [empWorkshop, setEmpWorkshop] = useState('')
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
  const [sample, setSample] = useState('')
  const trial = useMemo(() => vocabType === 'alias_rule' ? testAliasRule(vocabRawPattern, vocabCanonical, sample) : null,
    [vocabType, vocabRawPattern, vocabCanonical, sample])
  const [vocabPriority, setVocabPriority] = useState('100')
  const [vocabActive, setVocabActive] = useState(true)

  // Status changes and deletion share the same confirmation modal.
  const [deleteTarget, setDeleteTarget] = useState<{
    id: number
    label: string
    mode: keyof typeof ROW_ACTIONS
  } | null>(null)
  const action = deleteTarget && ROW_ACTIONS[deleteTarget.mode]
  const [deleting, setDeleting] = useState(false)

  // Debounce keyword
  useEffect(() => {
    const t = window.setTimeout(() => {
      setKeyword(keywordInput.trim())
      setPage(1)
    }, 250)
    return () => window.clearTimeout(t)
  }, [keywordInput])

  const filters = useMemo(() => ({
    q: keyword || undefined,
    is_active: activeFilter === 'all' ? undefined : activeFilter === 'active',
    workshop: workshopFilter.trim() || undefined,
    process_type: rateProcessFilter || undefined,
    vocab_type: vocabTypeFilter || undefined,
    category: vocabCategoryFilter || undefined,
  }), [keyword, activeFilter, workshopFilter, rateProcessFilter, vocabTypeFilter, vocabCategoryFilter])
  const selectedFilters = [
    keyword && `搜索：${keyword}`,
    activeFilter !== 'all' && `状态：${activeFilter === 'active' ? '启用' : '停用'}`,
    filters.workshop && `车间：${filters.workshop}`,
    rateProcessFilter && `工序：${PROCESS_LABELS[rateProcessFilter].label}`,
    vocabTypeFilter && `类型：${VOCAB_TYPE_LABELS[vocabTypeFilter].label}`,
    vocabCategoryFilter && `分类：${CATEGORY_LABELS[vocabCategoryFilter]}`,
  ].filter(Boolean)
  const hasFilters = selectedFilters.length > 0
  const clearFilters = () => {
    setKeywordInput('')
    setKeyword('')
    setActiveFilter('all')
    setWorkshopFilter('')
    setRateProcessFilter('')
    setVocabTypeFilter('')
    setVocabCategoryFilter('')
    setPage(1)
  }

  const loadData = useCallback(async () => {
    const seq = ++reqSeq.current
    setLoading(true)
    setLoadFailed(false)
    const params = {
      ...filters,
      page,
      page_size: PAGE_SIZE,
      sort,
      order,
    }
    try {
      let total: number
      if (activeTab === 'employees') {
        const res = await masterDataApi.employees.list(params)
        if (seq !== reqSeq.current) return
        setEmployees(res.items)
        total = res.total
      } else if (activeTab === 'piece_rates') {
        const res = await masterDataApi.pieceRates.list(params)
        if (seq !== reqSeq.current) return
        setPieceRates(res.items)
        total = res.total
      } else {
        const res = await masterDataApi.vocabularies.list(params)
        if (seq !== reqSeq.current) return
        setVocabularies(res.items)
        total = res.total
      }
      setTotal(total)
      if (page > 1 && (page - 1) * PAGE_SIZE >= total) {
        setPage(Math.max(1, Math.ceil(total / PAGE_SIZE)))
      }
    } catch (err) {
      if (seq !== reqSeq.current) return
      setLoadFailed(true)
      setTotal(0)
      showToast(err instanceof ApiError ? err.message : '加载基础资料失败', 'error')
    } finally {
      if (seq === reqSeq.current) setLoading(false)
    }
  }, [
    activeTab,
    sort,
    order,
    filters,
    page,
    showToast,
  ])

  useEffect(() => {
    void loadData()
    return () => {
      reqSeq.current++
    }
  }, [loadData, revision])

  const handleSwitchTab = (tab: TabKey) => {
    if (tab === activeTab) return
    const key = SORT_KEYS[tab][0]
    setSort(tab, key, defaultOrder(key))
  }

  const handleSort = (key: string) => {
    setPage(1)
    setSort(activeTab, key, key === sort ? (order === 'asc' ? 'desc' : 'asc') : defaultOrder(key))
  }
  const sortProps = { activeSort: sort, order, onSort: handleSort }

  // ===== Open Create / Edit Modals =====
  const openCreateModal = () => {
    if (activeTab === 'employees') {
      setEditingEmp(null)
      setEmpCode('')
      setEmpName('')
      setEmpWorkshop('')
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
      setSample('')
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
    setEmpModalOpen(true)
  }

  const openEditPieceRate = (rate: PieceRate) => {
    setEditingRate(rate)
    setRateProductKey(rate.product_key)
    setRateProcessType(rate.process_type)
    setRateUnitPrice(String(rate.unit_price))
    setRateWorkshop(rate.workshop || '')
    setRateRemark(rate.remark || '')
    setRateModalOpen(true)
  }

  const openEditVocab = (vocab: SpecVocabulary) => {
    setEditingVocab(vocab)
    setVocabType(vocab.vocab_type)
    setVocabCategory(vocab.category)
    setSample('')
    setVocabRawPattern(vocab.raw_pattern)
    setVocabCanonical(vocab.canonical_value || '')
    setVocabPriority(String(vocab.priority))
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
        workshop: empWorkshop.trim(),
      }
      if (editingEmp) {
        await masterDataApi.employees.update(editingEmp.id, payload)
        showToast('员工信息已更新', 'success')
      } else {
        const created = await masterDataApi.employees.create({ ...payload, is_active: empActive })
        // 新增接口仍会给空车间补默认值，编辑接口允许显式清空。
        if (!payload.workshop && created.workshop) {
          try {
            await masterDataApi.employees.update(created.id, { workshop: '' })
          } catch (err) {
            setEditingEmp(created)
            setRevision(value => value + 1)
            showToast(`员工已新增，清空车间失败，请重新保存：${err instanceof ApiError ? err.message : '请求失败'}`, 'error')
            return
          }
        }
        showToast('已新增员工记录', 'success')
      }
      setEmpModalOpen(false)
      setRevision((value) => value + 1)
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
      }
      if (editingRate) {
        await masterDataApi.pieceRates.update(editingRate.id, payload)
        showToast('工价记录已更新', 'success')
      } else {
        await masterDataApi.pieceRates.create({ ...payload, is_active: rateActive })
        showToast('已新增工价记录', 'success')
      }
      setRateModalOpen(false)
      setRevision((value) => value + 1)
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
      }
      if (editingVocab) {
        await masterDataApi.vocabularies.update(editingVocab.id, payload)
        showToast('词表记录已更新', 'success')
      } else {
        await masterDataApi.vocabularies.create({ ...payload, is_active: vocabActive })
        showToast('已新增词表记录', 'success')
      }
      setVocabModalOpen(false)
      setRevision((value) => value + 1)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !action) return
    const { id, mode } = deleteTarget
    setDeleting(true)
    try {
      if (mode === 'enable') {
        await api.update(id, { is_active: true })
      } else {
        await api.remove(id, mode === 'delete')
      }
      showToast(`已${action.label}记录`, 'success')
      setDeleteTarget(null)
      setRevision((value) => value + 1)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : `${action.label}失败`, 'error')
    } finally {
      setDeleting(false)
    }
  }

  const renderStatusActions = (row: Employee | PieceRate | SpecVocabulary, label: string) => {
    const { id, is_active: active } = row
    return (
      <>
        <Button
          size="xs"
          variant={active ? 'danger-outline' : 'outline'}
          onClick={() => setDeleteTarget({ id, label, mode: active ? 'disable' : 'enable' })}
        >
          {active ? '停用' : '启用'}
        </Button>
        {!active && (
          <Button
            size="xs"
            variant="danger-outline"
            onClick={() => setDeleteTarget({ id, label, mode: 'delete' })}
          >
            <Trash2 className="h-3 w-3" />
            删除
          </Button>
        )}
      </>
    )
  }

  // ===== Bulk Import (2-step dry_run preview -> confirm) =====
  const handleImportFile = async (file: File) => {
    setImporting(true)
    try {
      const res = await api.import(file, true)
      if (!res.preview_token) {
        showToast('未收到预检令牌，请重新预检', 'error')
        return
      }
      setPreviewFilter('all')
      setPendingImportFile(file)
      setImportPreview(res)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导入预检失败', 'error')
    } finally {
      setImporting(false)
    }
  }

  const handleConfirmImport = async () => {
    if (!pendingImportFile || !importPreview?.preview_token || !validCount) return
    setConfirmingImport(true)
    try {
      const res = await api.import(pendingImportFile, false, {
        preview_token: importPreview.preview_token,
        skip_errors: errorRows.length > 0,
      })
      showToast(
        `导入完成：新增 ${formatNumber(res.created)} 条，更新 ${formatNumber(res.updated)} 条，跳过 ${formatNumber(res.skipped)} 条`,
        res.errors.length > 0 ? 'warning' : 'success',
      )
      setImportPreview(null)
      setPendingImportFile(null)
      setRevision((value) => value + 1)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setImportPreview(null)
        setPendingImportFile(null)
        setRevision(value => value + 1)
        showToast('数据或文件已变化，请点击“批量导入”重新选择文件并预检', 'warning')
        return
      }
      showToast(err instanceof ApiError ? err.message : '批量导入失败', 'error')
    } finally {
      setConfirmingImport(false)
    }
  }

  // ===== Export Handler =====
  const countPending = loading || keywordInput.trim() !== keyword
  const emptyLibrary = !countPending && !loadFailed && !hasFilters && total === 0
  const exportDisabled = countPending || loadFailed || total === 0 || exportingFormat !== null
  const exportCount = countPending || loadFailed ? '' : `（${formatNumber(total)} 条）`
  const handleExport = async (format: ExportFormat) => {
    setExportingFormat(format)
    try {
      await api.export(format, filters)
      showToast(`已导出 ${format.toUpperCase()} 文件`, 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出失败', 'error')
    } finally {
      setExportingFormat(null)
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  const tabs: { key: TabKey; label: string }[] = [
    { key: 'employees', label: '员工花名册' },
    { key: 'piece_rates', label: '工价库' },
    { key: 'vocabularies', label: '规格词库' },
  ]

  const searchPlaceholder =
    activeTab === 'employees'
      ? '搜工号 / 姓名 / 车间'
      : activeTab === 'piece_rates'
        ? '搜品名 / 车间 / 备注'
        : '搜原文词条 / 规范值'

  return (
    <PageFrame variant="list">
      <h1 className="wl-page-title mb-4">基础资料</h1>

      {/* Tabs */}
      <div className="mb-4 flex items-center gap-1 border-b border-slate-200">
        {tabs.map((tab) => {
          const active = activeTab === tab.key
          return (
            <button
              key={tab.key}
              type="button"
              aria-pressed={active}
              onClick={() => handleSwitchTab(tab.key)}
              className={`relative flex items-center gap-1.5 px-2 py-2.5 text-sm font-medium transition-colors sm:px-4 cursor-pointer ${
                active ? 'text-blue-600' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <span>{tab.label}</span>
              {active && <span className="absolute right-0 bottom-0 left-0 h-0.5 bg-blue-600" />}
            </button>
          )
        })}
      </div>

      {/* Toolbar */}
      <div className="mb-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2 [&_input]:h-9 [&_input]:bg-white [&_input]:text-sm [&_select]:h-9 [&_select]:text-sm">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              aria-label={searchPlaceholder}
              value={keywordInput}
              onChange={(e) => setKeywordInput(e.target.value)}
              placeholder={searchPlaceholder}
              className="h-8 w-56 rounded-md border border-slate-200 pr-2.5 pl-8 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500"
            />
          </div>

          <select
            value={activeFilter}
            onChange={(e) => {
              setActiveFilter(e.target.value as 'all' | 'active' | 'inactive')
              setPage(1)
            }}
            aria-label="状态筛选"
            className="h-8 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500"
          >
            <option value="all">状态：全部</option>
            <option value="active">启用</option>
            <option value="inactive">停用</option>
          </select>

          {activeTab !== 'vocabularies' && (
            <>
              <datalist id="master-workshops">
                {[...workshops].map(name => <option key={name} value={name} />)}
              </datalist>
              <input
                list="master-workshops"
                aria-label="车间筛选"
                placeholder="全部车间"
                value={workshopFilter}
                onChange={e => { setWorkshopFilter(e.target.value); setPage(1) }}
                className="h-8 w-36 rounded-md border border-slate-200 px-2.5 text-xs text-slate-700"
              />
            </>
          )}
          {activeTab === 'piece_rates' && (
            <select
              value={rateProcessFilter}
              onChange={(e) => {
                setRateProcessFilter(e.target.value as ProcessType | '')
                setPage(1)
              }}
              aria-label="工序筛选"
              className="h-8 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500"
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
                onChange={(e) => {
                  setVocabTypeFilter(e.target.value as VocabType | '')
                  setPage(1)
                }}
                aria-label="词条类型筛选"
                className="h-8 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500"
              >
                <option value="">全部类型</option>
                <option value="hint_term">识别提示词</option>
                <option value="alias_rule">别名规则</option>
              </select>
              <select
                value={vocabCategoryFilter}
                onChange={(e) => {
                  setVocabCategoryFilter(e.target.value as VocabCategory | '')
                  setPage(1)
                }}
                aria-label="分类筛选"
                className="h-8 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500"
              >
                <option value="">全部分类</option>
                <option value="product">品名</option>
                <option value="craft">工艺</option>
                <option value="unit">单位</option>
                <option value="process">工序</option>
              </select>
            </>
          )}
          {(hasFilters || keywordInput) && <Button variant="ghost" size="md" onClick={clearFilters}>重置筛选</Button>}
        </div>
        {hasFilters && <p className="break-all text-xs text-slate-600">已选：{selectedFilters.join(' · ')}</p>}
        <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.xlsx,.xls"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void handleImportFile(file)
              e.target.value = ''
            }}
        />
        {!emptyLibrary && <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="md" onClick={() => downloadCsv(CSV_TEMPLATES[activeTab])}>
            <Download className="size-4" />下载导入模板
          </Button>
          <Button
            variant="outline"
            size="md"
            loading={exportingFormat === 'xlsx'}
            disabled={exportDisabled}
            onClick={() => void handleExport('xlsx')}
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            导出 Excel{exportCount}
          </Button>
          <Button
            variant="outline"
            size="md"
            loading={exportingFormat === 'csv'}
            disabled={exportDisabled}
            onClick={() => void handleExport('csv')}
          >
            <Download className="h-3.5 w-3.5" />
            导出 CSV{exportCount}
          </Button>
          <Button
            variant="outline"
            size="md"
            className="sm:ml-auto"
            loading={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5" />
            批量导入
          </Button>
          <Button variant="primary" size="md" onClick={openCreateModal}>
            <Plus className="h-3.5 w-3.5" />
            新增
          </Button>
        </div>}
        {activeTab === 'piece_rates' && <p className="w-full text-xs text-slate-600">{RATE_PRIORITY}</p>}
      </div>

      {/* Table Container */}
      <div className="overflow-hidden rounded-[10px] border border-wl-border bg-white">
        {countPending && total > 0 && <p role="status" className="bg-wl-soft px-4 py-2 text-wl-strong">更新中… 暂显示上次结果</p>}
        {countPending && total === 0 ? (
          <div role="status" className="animate-pulse divide-y divide-slate-100">
            <span className="sr-only">正在加载基础资料…</span>
            <div className="h-10 bg-slate-50" />
            {[1, 2, 3, 4].map(i => <div key={i} className="grid h-12 grid-cols-4 items-center gap-8 px-4">
              {[1, 2, 3, 4].map(j => <div key={j} className="h-3 rounded bg-slate-100" />)}
            </div>)}
          </div>
        ) : loadFailed ? (
          <EmptyState tone="error" title="基础资料加载失败" action={<Button variant="outline" onClick={() => void loadData()}>重试</Button>} />
        ) : emptyLibrary ? (
          <EmptyState
            title={`${tabs.find(tab => tab.key === activeTab)?.label}暂无记录`}
            description="下载模板，替换示例行后上传。确认导入前可预览并检查错误行。"
            action={<>
              <Button size="md" variant="outline" onClick={() => downloadCsv(CSV_TEMPLATES[activeTab])}>
                <Download className="size-4" />下载导入模板
              </Button>
              <Button size="md" loading={importing} onClick={() => fileInputRef.current?.click()}>
                <Upload className="size-4" />批量导入（CSV / Excel）
              </Button>
            </>}
            secondaryAction={<Button size="md" variant="ghost" onClick={openCreateModal}>单条新增</Button>}
          />
        ) : total === 0 ? (
          <EmptyState title="筛选无结果" action={<Button variant="outline" onClick={clearFilters}>清空筛选</Button>} />
        ) : activeTab === 'employees' ? (
            <div className="overflow-x-auto" aria-busy={countPending} inert={countPending}>
              <table className="wl-table w-full min-w-[700px] border-collapse text-left">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <tr>
                    <SortableTh label="工号" sortKey="emp_code" {...sortProps} />
                    <SortableTh label="姓名" sortKey="name" {...sortProps} />
                    <SortableTh label="车间" sortKey="workshop" {...sortProps} />
                    <th className="px-4 py-3">状态</th>
                    <SortableTh label="更新时间" sortKey="updated_at" {...sortProps} />
                    <th className="px-4 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {employees.map((emp) => (
                    <tr key={emp.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                        {emp.emp_code}
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-800">{emp.name}</td>
                      <td className="px-4 py-3 text-slate-600">{emp.workshop || <span className="text-slate-300">{EMPTY}</span>}</td>
                      <td className="px-4 py-3">
                        <Badge tone={emp.is_active ? 'emerald' : 'slate'}>
                          {emp.is_active ? '已启用' : '已停用'}
                        </Badge>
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
                          {renderStatusActions(emp, `员工 ${emp.emp_code}（${emp.name}）`)}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
        ) : activeTab === 'piece_rates' ? (
            <div className="overflow-x-auto" aria-busy={countPending} inert={countPending}>
              <table className="wl-table w-full min-w-[960px] border-collapse text-left">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <tr>
                    <SortableTh label="品名" sortKey="product_key" {...sortProps} />
                    <SortableTh label="工序" sortKey="process_type" {...sortProps} />
                    <SortableTh label="标准单价" sortKey="unit_price" align="right" {...sortProps} />
                    <th className="px-4 py-3">适用车间</th>
                    <th className="px-4 py-3">备注</th>
                    <th className="px-4 py-3">状态</th>
                    <SortableTh label="更新时间" sortKey="updated_at" {...sortProps} />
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
                          {formatUnitPrice(rate.unit_price)}
                        </td>
                        <td className="px-4 py-3 text-slate-600">
                          {rate.workshop ? rate.workshop : <span className="text-slate-400">通用（不限）</span>}
                        </td>
                        <td className="max-w-sm wrap-anywhere px-4 py-3 text-slate-600">
                          {rate.remark || <span className="text-slate-300">{EMPTY}</span>}
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone={rate.is_active ? 'emerald' : 'slate'}>
                            {rate.is_active ? '已启用' : '已停用'}
                          </Badge>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-500 tabular-nums whitespace-nowrap">
                          {formatDateTime(rate.updated_at)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button size="xs" variant="outline" onClick={() => openEditPieceRate(rate)}>
                              <Pencil className="h-3 w-3" />
                              编辑
                            </Button>
                            {renderStatusActions(rate, `工价「${rate.product_key} / ${procMeta.label} / ${rate.workshop || '通用'}」`)}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
        ) : (
          <div className="overflow-x-auto" aria-busy={countPending} inert={countPending}>
            <table className="wl-table w-full min-w-[840px] border-collapse text-left">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <tr>
                  <SortableTh label="词条类型" sortKey="vocab_type" {...sortProps} />
                  <th className="px-4 py-3">分类</th>
                  <SortableTh label="匹配原文" sortKey="raw_pattern" {...sortProps} />
                  <th className="px-4 py-3">规范值</th>
                  <SortableTh label="优先级" sortKey="priority" align="right" {...sortProps} />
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
                        {v.canonical_value || <span className="text-slate-300">{EMPTY}</span>}
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-slate-600 tabular-nums">
                        {formatNumber(v.priority)}
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={v.is_active ? 'emerald' : 'slate'}>
                          {v.is_active ? '已启用' : '已停用'}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button size="xs" variant="outline" onClick={() => openEditVocab(v)}>
                            <Pencil className="h-3 w-3" />
                            编辑
                          </Button>
                          {renderStatusActions(v, `${typeMeta.label}「${CATEGORY_LABELS[v.category]} / ${v.raw_pattern}」`)}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {!countPending && total > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/70 px-4 py-2.5 text-xs text-slate-600">
            <span className="tabular-nums">共 {formatNumber(total)} 条</span>
            <div className="flex items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                上一页
              </Button>
              <span className="tabular-nums text-slate-700">
                第 {formatNumber(page)} / {formatNumber(totalPages)} 页
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                下一页
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Employee Create/Edit Modal */}
      <Modal
        open={empModalOpen}
        dismissible={!saving}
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
              data-autofocus
              className="h-9 w-full font-mono rounded-md border border-slate-300 px-3 text-sm tabular-nums focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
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
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">车间</label>
            <input
              type="text"
              list="master-workshops"
              aria-label="车间"
              value={empWorkshop}
              onChange={(e) => setEmpWorkshop(e.target.value)}
              placeholder="可留空、选择已有车间或输入新车间"
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          {!editingEmp && (
            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={empActive}
                onChange={(e) => setEmpActive(e.target.checked)}
                className="h-4 w-4 rounded-md border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>启用</span>
            </label>
          )}
        </form>
      </Modal>

      {/* PieceRate Create/Edit Modal */}
      <Modal
        open={rateModalOpen}
        dismissible={!saving}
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
              data-autofocus
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">工序类型 *</label>
              <select
                value={rateProcessType}
                onChange={(e) => setRateProcessType(e.target.value as ProcessType)}
                className="h-9 w-full rounded-md border border-slate-300 bg-white px-2.5 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              >
                <option value="main">主加工</option>
                <option value="chemao">车毛</option>
                <option value="chengmao">称毛</option>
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
                className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm tabular-nums focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">适用车间（留空表示通用）</label>
            <input
              type="text"
              list="master-workshops"
              aria-label="适用车间"
              value={rateWorkshop}
              onChange={(e) => setRateWorkshop(e.target.value)}
              placeholder="可留空、选择已有车间或输入新车间"
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
            <p className="mt-1 text-xs text-slate-600">{RATE_PRIORITY}</p>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">备注</label>
            <input
              type="text"
              value={rateRemark}
              onChange={(e) => setRateRemark(e.target.value)}
              placeholder="选填说明"
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          {!editingRate && (
            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={rateActive}
                onChange={(e) => setRateActive(e.target.checked)}
                className="h-4 w-4 rounded-md border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>启用</span>
            </label>
          )}
        </form>
      </Modal>

      {/* Vocabulary Create/Edit Modal */}
      <Modal
        open={vocabModalOpen}
        dismissible={!saving}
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
                className="h-9 w-full rounded-md border border-slate-300 bg-white px-2.5 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              >
                <option value="hint_term">识别提示词</option>
                <option value="alias_rule">别名规则</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">分类 *</label>
              <select
                value={vocabCategory}
                onChange={(e) => setVocabCategory(e.target.value as VocabCategory)}
                className="h-9 w-full rounded-md border border-slate-300 bg-white px-2.5 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              >
                <option value="product">品名</option>
                <option value="craft">工艺</option>
                <option value="unit">单位</option>
                <option value="process">工序</option>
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
              data-autofocus
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">
              规范值 {vocabType === 'alias_rule' ? '*' : '（识别提示词可留空）'}
            </label>
            <input
              type="text"
              value={vocabCanonical}
              onChange={(e) => setVocabCanonical(e.target.value)}
              placeholder={vocabType === 'alias_rule' ? '如 撕片' : '选填'}
              required={vocabType === 'alias_rule'}
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          {trial && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <input aria-label="试测原始品名" placeholder="试测原始品名" value={sample}
                onChange={e => setSample(e.target.value)} className="h-8 min-w-0 flex-1 rounded-md border border-slate-300 px-2" />
              <span role="status" className={`max-w-full break-all ${!trial.valid ? 'text-rose-700' : trial.matched ? 'text-emerald-700' : 'text-slate-600'}`}>
                {!trial.valid ? `正则错误：${trial.error}${trial.legacyFallback ? '（仅旧规则字面回退命中，保存前需修正语法）' : ''}`
                  : trial.matched ? `命中 → 归一化为「${trial.output}」` : '未命中（保持原文）'}
              </span>
            </div>
          )}
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">优先级（越大越优先匹配）</label>
            <input
              type="number"
              step="1"
              value={vocabPriority}
              onChange={(e) => setVocabPriority(e.target.value)}
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm tabular-nums focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          {!editingVocab && (
            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={vocabActive}
                onChange={(e) => setVocabActive(e.target.checked)}
                className="h-4 w-4 rounded-md border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>启用</span>
            </label>
          )}
        </form>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        dismissible={!deleting}
        onClose={() => !deleting && setDeleteTarget(null)}
        title={`确认${action?.label ?? ''}`}
        footer={
          <>
            <Button variant="outline" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              取消
            </Button>
            <Button
              variant={deleteTarget?.mode === 'enable' ? 'emerald' : 'danger'}
              onClick={handleConfirmDelete}
              loading={deleting}
            >
              确认{action?.label}
            </Button>
          </>
        }
      >
        <p className="break-words text-sm leading-relaxed text-slate-700">
          {action?.label}<strong>{deleteTarget?.label}</strong>后，{action?.message}
        </p>
      </Modal>

      {/* 2-Step Dry-Run Import Preview Modal */}
      <Modal
        open={Boolean(importPreview)}
        dismissible={!confirmingImport}
        onClose={() => {
          if (!confirmingImport) {
            setImportPreview(null)
            setPendingImportFile(null)
          }
        }}
        title="导入预检"
        maxWidthClass="max-w-3xl"
        footer={
          <>
            <Button
              variant="outline"
              disabled={confirmingImport}
              onClick={() => {
                setImportPreview(null)
                setPendingImportFile(null)
              }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              loading={confirmingImport}
              disabled={!validCount || !importPreview?.preview_token}
              onClick={() => void handleConfirmImport()}
            >
              {errorRows.length > 0
                ? `跳过 ${errorRows.length} 条错误，仅导入 ${validCount} 条有效数据`
                : '确认导入'}
            </Button>
          </>
        }
      >
        {importPreview && (
          <div className="space-y-4">
            {pendingImportFile && (
              <p className="text-xs text-slate-500">
                预检文件：<span className="font-medium text-slate-700">{pendingImportFile.name}</span>
              </p>
            )}
            <div className="grid grid-cols-4 gap-3 text-center">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
                <p className="text-xs text-emerald-700">新增</p>
                <p className="mt-1 text-lg font-semibold text-emerald-800 tabular-nums">
                  {formatNumber(importPreview.created)}
                </p>
              </div>
              <div className="rounded-lg border border-blue-200 bg-blue-50 p-3">
                <p className="text-xs text-blue-700">更新</p>
                <p className="mt-1 text-lg font-semibold text-blue-800 tabular-nums">
                  {formatNumber(importPreview.updated)}
                </p>
              </div>
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-xs text-amber-700">跳过</p>
                <p className="mt-1 text-lg font-semibold text-amber-800 tabular-nums">
                  {formatNumber(importPreview.skipped)}
                </p>
              </div>
              <div className="rounded-lg border border-rose-200 bg-rose-50 p-3">
                <p className="text-xs text-rose-700">错误</p>
                <p className="mt-1 text-lg font-semibold text-rose-800 tabular-nums">
                  {formatNumber(importPreview.errors.length)}
                </p>
              </div>
            </div>

            {importPreview.errors.length === 0 ? (
              <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 text-xs text-emerald-800">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                <span>预检通过。</span>
              </div>
            ) : (
              <div className="rounded-lg border border-rose-200 bg-rose-50/70 p-3 text-xs text-rose-900">
                <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-rose-800">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
                  <span>以下 {formatNumber(importPreview.errors.length)} 行存在错误（导入时将被跳过）：</span>
                </div>
                <ul className="max-h-32 list-disc space-y-1 overflow-y-auto pl-4 text-rose-800">
                  {importPreview.errors.map((err, idx) => (
                    <li key={idx}>{err}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <select
                aria-label="预检结果筛选"
                value={previewFilter}
                onChange={e => setPreviewFilter(e.target.value)}
                className="h-8 rounded-md border border-slate-200 px-2 text-xs"
              >
                <option value="all">全部</option>
                <option value="update">仅更新</option>
                <option value="create">仅新增</option>
                <option value="error">仅错误</option>
              </select>
              {errorRows.length > 0 && (
                <Button size="sm" variant="outline" onClick={() => downloadImportErrors(errorRows)}>
                  <Download className="h-3.5 w-3.5" />下载错误行 CSV
                </Button>
              )}
            </div>
            {previewRows.length === 0 ? (
              <p className="text-center text-sm text-slate-500">没有符合条件的预检记录</p>
            ) : (
              <div className="overflow-hidden rounded-lg border border-slate-200">
                <div className="max-h-64 overflow-y-auto">
                  <table className="wl-table w-full border-collapse text-left">
                    <thead className="sticky top-0 border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
                      <tr>
                        <th className="w-16 px-3 py-2">行号</th>
                        <th className="w-20 px-3 py-2">动作</th>
                        <th className="px-3 py-2">标识</th>
                        <th className="px-3 py-2">说明 / 字段变更（原值 → 新值）</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {previewRows.map((r, idx) => {
                        const actionMeta = IMPORT_ACTION_LABELS[r.action] || {
                          label: r.action,
                          tone: 'amber' as const,
                        }
                        return (
                          <tr key={`${r.row}-${idx}`} className="hover:bg-slate-50/70">
                            <td className="px-3 py-2 tabular-nums text-slate-500">{formatNumber(r.row)}</td>
                            <td className="px-3 py-2">
                              <Badge tone={actionMeta.tone}>{actionMeta.label}</Badge>
                            </td>
                            <td className="px-3 py-2 font-mono tabular-nums font-medium text-slate-800">{r.key || <span className="text-slate-300">{EMPTY}</span>}</td>
                            <td className="space-y-1 px-3 py-2 break-words text-slate-600">
                              {r.message}
                              {(r.field_diffs?.length ? r.field_diffs : r.changes)?.map(diff => (
                                <div key={diff.field} className="tabular-nums">
                                  {diff.label || diff.field}：
                                  <del className="bg-rose-50 text-rose-800">{String(diff.before ?? '') || '（空）'}</del>
                                  {' → '}
                                  <strong className="bg-emerald-50 text-emerald-800">{String(diff.after ?? '') || '（空）'}</strong>
                                </div>
                              ))}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>
    </PageFrame>
  )
}
