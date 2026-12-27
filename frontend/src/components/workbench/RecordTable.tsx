import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  AlertCircle,
  Check,
  CalendarDays,
  Clock,
  Loader2,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import type {
  DailyCell,
  DateColumnHeader,
  EmployeeSuggestion,
  FlagItem,
  OCRSnapshot,
  ProcessType,
  SubmissionImage,
  WorkRecord,
} from '../../api/types'
import { computePreviewAmount, isCellChanged, summarizeQuantitiesByUnit, sumRecordAmountsExact } from '../../api/validation'
import { EMPTY, formatMoney, formatNumber, formatPercent, formatUnitPrice } from '../../utils/format'
import { isDialogOpen, isEditableKeyboardTarget } from '../../utils/keyboard'
import { Badge, type BadgeTone } from '../ui/Badge'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { NotePopover } from './NotePopover'
import { resolveLowConfidenceCellCol } from '../../utils/imageCacheLru'
import { dailyTotal, EmployeeSuggestions, parsePrice, rowEvidence, WhisperCard, type WhisperKind } from './WhisperCard'
import type { ViewScope } from './ValidationBar'

export type FocusField =
  | 'staff_code'
  | 'staff_name'
  | 'product_spec'
  | 'quantity'
  | 'unit_price'
  | 'amount'
  | 'daily_cells'
  | `daily_cells.${number}`

// ReviewAnnotation.field preserves the column index, not the array offset or OCR date.
export function dailyColumn(field?: string | null): number | null {
  const match = /^daily_cells\.(0|[1-9]\d*)$/.exec(field ?? '')
  return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : null
}

export function mapFieldNameToFocusField(field?: string | null, code?: string): FocusField | undefined {
  if (code === 'ROW_SUM_MISMATCH') return 'daily_cells'
  if (field === 'emp_label_raw') return 'staff_code'
  if (field === 'amount' || field === 'daily_cells') return field
  const col = dailyColumn(field)
  return col === null ? fields.find(name => name === field) : `daily_cells.${col}`
}

export interface FocusTarget {
  recordId: number
  field?: FocusField
  seq: number
}

type ViewMode = 'paper' | 'grouped'
type ImageCommand = 'zoomIn' | 'zoomOut' | 'rotate' | 'peekOrigStart' | 'peekOrigEnd' | 'prevImage' | 'nextImage'
const imageKeys: Record<string, ImageCommand> = {
  Equal: 'zoomIn', Minus: 'zoomOut', KeyR: 'rotate', KeyO: 'peekOrigStart', Comma: 'prevImage', Period: 'nextImage',
  '=': 'zoomIn', '-': 'zoomOut', r: 'rotate', o: 'peekOrigStart', ',': 'prevImage', '.': 'nextImage',
}
const fields = ['staff_code', 'staff_name', 'product_spec', 'quantity', 'unit_price'] as const
type BusinessField = typeof fields[number]
type Employee = { emp_code: string; name: string; workshop?: string }

export interface RecordTableProps {
  viewMode?: ViewMode
  onViewModeChange?: (mode: ViewMode) => void
  onImageCommand?: (cmd: ImageCommand) => void
  allBatchRecords?: WorkRecord[]
  employees?: Employee[]
  onInsertRecord?: (recordId: number, position: 'above' | 'below') => void
  onDuplicateRecord?: (recordId: number) => void
  pinnedRecordIds?: Set<number>
  onPinCellIssue?: (record: WorkRecord, field: string, fieldLabel: string) => void
  pinnedCellKeys?: ReadonlySet<string>
  mode: 'edit' | 'readonly'
  readOnly?: boolean
  images: SubmissionImage[]
  activeImageId: number | null
  scope: ViewScope
  records: WorkRecord[]
  onlyIssues?: boolean
  focusTarget?: FocusTarget | null
  onFocusTargetConsumed?: () => void
  selectedRecordId?: number | null
  onRowFocus?: (recordId: number, imageId: number | null, colIndex?: number | null, autoZoom?: boolean) => void
  disabled?: boolean
  lowConfidenceThreshold?: number
  timedOutImageIds?: Set<number> | number[]
  reprocessingImageId?: number | null
  onSelectImage: (imageId: number) => void
  onUpdateRecord?: (recordId: number, patch: Partial<WorkRecord>) => void
  onUpdateDailyCell?: (recordId: number, colIndex: number, value: number | null) => void
  onToggleResolveFlag?: (recordId: number, flagCode: string) => void
  onRevertRecord?: (recordId: number) => void
  onDeleteRecord?: (recordId: number) => void
  onAddRecord?: (processType?: ProcessType) => void
  onDeleteFailedImage?: (imageId: number) => void
  onReprocessImage?: (imageId: number) => void
  onApplyPriceCandidate?: (recordId: number, unitPrice: number) => void
  onOpenDuplicateSubmission?: (submissionId: number) => void
}

// First Han character of each syllable in ICU pinyin order. Polyphonic names use the default reading.
const pinyin = new Intl.Collator('zh-CN-u-co-pinyin')
const syllables = `吖a 哎ai 安an 肮ang 凹ao 丷ba 挀bai 扳ban 邦bang 勹bao 卑bei 奔ben 伻beng 屄bi 边bian 灬biao 憋bie 汃bin 冫bing 癶bo 峬bu
嚓ca 偲cai 参can 仓cang 撡cao 冊ce 嵾cen 曽ceng 叉cha 芆chai 辿chan 伥chang 抄chao 车che 抻chen 阷cheng 吃chi 充chong 抽chou 出chu 揣chuai 巛chuan 刅chuang 吹chui 旾chun 逴chuo 呲ci 匆cong 凑cou 粗cu 汆cuan 崔cui 邨cun 搓cuo
咑da 呆dai 丹dan 当dang 刀dao 嘚de 扥den 灯deng 氐di 敁dian 刁diao 爹die 丁ding 丟diu 东dong 吺dou 厾du 耑duan 垖dui 吨dun 多duo 妸e 诶ei 奀en 儿er 发fa 帆fan 匚fang 飞fei 分fen 丰feng 仏fo 紑fou 夫fu
旮ga 侅gai 甘gan 冈gang 皋gao 戈ge 给gei 根gen 刯geng 工gong 勾gou 估gu 瓜gua 乖guai 关guan 光guang 归gui 丨gun 呙guo 哈ha 咍hai 佄han 夯hang 茠hao 诃he 黒hei 拫hen 亨heng 叿hong 齁hou 乎hu 花hua 怀huai 欢huan 巟huang 灰hui 昏hun 吙huo
丌ji 加jia 戋jian 江jiang 艽jiao 阶jie 巾jin 坕jing 冂jiong 丩jiu 凥ju 姢juan 噘jue 军jun 咔ka 开kai 刊kan 忼kang 尻kao 匼ke 肎ken 劥keng 空kong 抠kou 扝ku 夸kua 蒯kuai 宽kuan 匡kuang 亏kui 坤kun 扩kuo
垃la 来lai 兰lan 啷lang 捞lao 仂le 勒lei 崚leng 哩li 俩lia 奁lian 良liang 撩liao 毟lie 拎lin 伶ling 溜liu 龙long 瞜lou 噜lu 娈luan 掠lve 抡lun 啰luo 吕lv 妈ma 埋mai 嫚man 牤mang 猫mao 嚒me 呅mei 椚men 擝meng 咪mi 宀mian 喵miao 乜mie 民min 名ming 谬miu 摸mo 哞mou 毪mu
拏na 腉nai 囡nan 囔nang 孬nao 疒ne 娞nei 恁nen 妮ni 拈nian 娘niang 鸟niao 捏nie 囜nin 宁ning 妞niu 农nong 羺nou 奴nu 奻nuan 疟nve 郍nuo 女nv 喔o 讴ou 妑pa 拍pai 眅pan 乓pang 抛pao 呸pei 喷pen 匉peng 丕pi 囨pian 剽piao 氕pie 姘pin 乒ping 钋po 剖pou 仆pu
七qi 掐qia 千qian 呛qiang 悄qiao 苆qie 亲qin 靑qing 卭qiong 丘qiu 区qu 奍quan 炔que 夋qun 呥ran 穣rang 娆rao 惹re 人ren 扔reng 日ri 戎rong 厹rou 邚ru 堧ruan 婑rui 瞤run 捼ruo
仨sa 毢sai 三san 桒sang 掻sao 閪se 森sen 僧seng 杀sha 筛shai 山shan 伤shang 弰shao 奢she 申shen 升sheng 尸shi 収shou 书shu 刷shua 衰shuai 闩shuan 双shuang 脽shui 吮shun 说shuo 厶si 忪song 凁sou 苏su 狻suan 夊sui 孙sun 唆suo
他ta 囼tai 坍tan 汤tang 夲tao 忑te 熥teng 剔ti 天tian 旫tiao 帖tie 厅ting 囲tong 偷tou 凸tu 湍tuan 推tui 吞tun 乇tuo 屲wa 歪wai 弯wan 尢wang 危wei 昷wen 翁weng 挝wo 乌wu
夕xi 呷xia 仙xian 乡xiang 灱xiao 些xie 心xin 星xing 凶xiong 休xiu 吁xu 吅xuan 削xue 坃xun 丫ya 恹yan 央yang 幺yao 倻ye 一yi 囙yin 应ying 哟yo 佣yong 优you 込yu 囦yuan 曰yue 晕yun
帀za 災zai 兂zan 匨zang 傮zao 则ze 贼zei 怎zen 増zeng 扎zha 夈zhai 枬zhan 张zhang 佋zhao 蜇zhe 贞zhen 凧zheng 之zhi 中zhong 州zhou 朱zhu 抓zhua 跩zhuai 专zhuan 妆zhuang 隹zhui 宒zhun 拙zhuo 乲zi 宗zong 邹zou 租zu 钻zuan 厜zui 尊zun 嘬zuo`.split(/\s+/).sort((a, b) => pinyin.compare(a[0], b[0]))

function nameKeys(name: string) {
  const parts = Array.from(name.toLowerCase(), char => {
    if (!/[一-鿿]/.test(char)) return char
    let lo = 0, hi = syllables.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (pinyin.compare(syllables[mid][0], char) <= 0) lo = mid + 1
      else hi = mid
    }
    return syllables[lo - 1]?.slice(1) ?? char
  })
  return { full: parts.join(''), initials: parts.map(part => part[0]).join('') }
}

const PROCESS_ORDER: ProcessType[] = ['main', 'chemao', 'chengmao']

const PROCESS_META: Record<ProcessType, { label: string; shortLabel: string; badgeClass: string }> = {
  main: {
    label: '主加工 · 上表',
    shortLabel: '主加工',
    badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
  },
  chemao: {
    label: '车毛 · 底部',
    shortLabel: '车毛',
    badgeClass: 'bg-slate-50 text-slate-700 border-slate-200',
  },
  chengmao: {
    label: '称毛 · 底部',
    shortLabel: '称毛',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
  },
}

const FLAG_LABELS: Record<string, string> = {
  PRICE_CONFLICT: '与工价库不同',
  MULTIPLE_MAIN_PRICES: '多候选',
  ALTERED_HANDWRITING: '字迹涂改',
  ROW_SUM_MISMATCH: '日格与合计不符',
  UNKNOWN_EMP_ID: '未知工号',
  MISSING_ROW_TOTAL: '合计缺失',
  LOW_CONFIDENCE: '低置信度',
  RATE_NOT_IN_MASTER: '工价库未匹配',
  DUPLICATE_ENTRY: '疑似重复录入',
  DUPLICATE_SHEET_NO: '重复单据',
  DUPLICATE_SHEET: '重复单据',
  MISSING_STAFF_CODE: '缺少工号',
  INVALID_QUANTITY: '数量异常',
  INVALID_PRICE: '单价异常',
  INVALID_EMP_LABEL: '工号异常',
  INVALID_UNIT_PRICE: '单价异常',
  MISSING_QUANTITY: '缺少数量',
  MISSING_UNIT_PRICE: '缺少单价',
  PRICE_INFERRED_BY_PROCESS: '工序单价',
  SUSPICIOUS_PRICE: '可疑单价',
}

// EmployeeSuggestions displays the reason after the name and passes the name back unchanged.
function withProcessLabels(record: WorkRecord): WorkRecord {
  const flags = record.flags.map(flag => {
    const list = flag.meta?.suggestions
    if (!Array.isArray(list)) return flag
    const suggestions = list.map((s: EmployeeSuggestion) => {
      if (!s?.process_type || !PROCESS_ORDER.includes(s.process_type)) return s
      const label = PROCESS_META[s.process_type].shortLabel
      return { ...s, reason: s.reason ? `${label} · ${s.reason}` : label }
    })
    return { ...flag, meta: { ...flag.meta, suggestions } }
  })
  return { ...record, flags }
}

function hasUnresolvedIssue(record: WorkRecord): boolean {
  return (record.flags || []).some(
    (f) => !f.resolved && (f.severity === 'error' || f.severity === 'warning'),
  )
}

export function reviewCellValue(record: WorkRecord, field: string): string | undefined {
  if (field === 'amount') return formatMoney(effectiveAmount(record))
  const col = dailyColumn(field)
  if (col === null) return undefined
  const cell = record.daily_cells.find(c => c.col_index === col)
  const value = cell?.value ?? (cell?.raw_text?.trim() || '空')
  return cell?.is_red_ink ? `红字单价 ${value}` : String(value)
}

function effectiveAmount(record: WorkRecord): number | null {
  const preview = computePreviewAmount(record.quantity, record.unit_price)
  if (preview !== null) return preview
  return record.amount ?? null
}

interface StatusItem {
  label: string
  tone: BadgeTone
  flag?: FlagItem
  kind?: WhisperKind
}

function getRecordStatus(record: WorkRecord, lowConfidenceThreshold: number, manualAddition: boolean) {
  const errors: StatusItem[] = []
  const warnings: StatusItem[] = []
  const notes: StatusItem[] = []
  const details: StatusItem[] = []
  const flags = record.flags || []
  const confidenceLabel = `低置信 ${formatPercent(record.confidence)}`
  for (const flag of flags) {
    const label = flag.code === 'LOW_CONFIDENCE' && record.confidence != null
      ? confidenceLabel
      : FLAG_LABELS[flag.code] || { error: '错误', warning: '待确认', info: '提醒' }[flag.severity]
    if (flag.resolved) details.push({ label, tone: 'emerald', flag })
    else if (flag.severity === 'error') errors.push({ label, tone: 'rose', flag })
    else if (flag.severity === 'warning') warnings.push({ label, tone: 'amber', flag })
    else if (flag.severity === 'info' && flag.code === 'PRICE_CONFLICT') {
      notes.push({ label, tone: 'slate', flag })
    } else details.push({ label, tone: 'blue', flag })
  }
  // During local edits the server may not have supplied a validation flag yet.
  if (
    record.confidence != null &&
    record.confidence < lowConfidenceThreshold &&
    !flags.some((flag) => flag.code === 'LOW_CONFIDENCE')
  ) {
    warnings.push({ label: confidenceLabel, tone: 'amber', kind: 'confidence' })
  }
  const items = [...errors, ...warnings, ...notes]
  if (!manualAddition) {
    if (record.is_manually_edited) items.push({ label: '已改', tone: 'violet' })
    if (record.ocr_snapshot === null) items.push({ label: '新增', tone: 'violet' })
  }
  return { items, details }
}

function RecordIssues({
  items,
  onToggleFlag,
  onApplyPrice,
}: {
  items: StatusItem[]
  onToggleFlag?: (code: string) => void
  onApplyPrice?: (price: number) => void
}) {
  if (!items.length) return null
  return (
    <div className="space-y-1 border-t border-slate-200 bg-white px-3 py-1.5">
      {items.map(({ flag, label, tone }, index) => {
        const price = flag?.code === 'PRICE_CONFLICT' && !flag.resolved
          ? parsePrice(flag.suggested_value)
          : null
        const canApplyPrice = price !== null && !!onApplyPrice
        const canToggleFlag = flag?.severity === 'warning' && !!onToggleFlag
        return (
          <div key={`${flag?.code || label}-${index}`} className="flex items-start gap-2 text-[11px]">
            <Badge size="xs" tone={tone}>
              {flag?.resolved ? `${label} · 已确认` : label}
            </Badge>
            {flag && <span className="min-w-0 flex-1 wrap-anywhere text-slate-600">{flag.message}</span>}
            {(canApplyPrice || canToggleFlag) && (
              <div className="flex shrink-0 items-center gap-1">
                {canApplyPrice && (
                  <button
                    type="button"
                    onClick={() => onApplyPrice(price)}
                    className="cursor-pointer rounded-md bg-blue-600 px-1.5 py-0.5 font-medium text-white hover:bg-blue-700"
                  >
                    改用 {formatUnitPrice(price)}
                  </button>
                )}
                {canToggleFlag && (
                  <button
                    type="button"
                    onClick={() => onToggleFlag(flag.code)}
                    className={`cursor-pointer rounded-md px-1.5 py-0.5 font-medium ${
                      flag.resolved
                        ? 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200'
                        : 'bg-amber-200/80 text-amber-950 hover:bg-amber-300'
                    }`}
                  >
                    {flag.resolved ? '撤销确认' : price !== null ? '保留图面' : '确认无误'}
                  </button>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function observeTableHead(head: HTMLTableSectionElement | null) {
  const container = head?.closest('table')?.parentElement
  if (!head || !container) return
  const measure = () => {
    container.style.setProperty('--thead-h', `${head.getBoundingClientRect().height}px`)
  }
  measure()
  const observer = new ResizeObserver(measure)
  observer.observe(head)
  return () => observer.disconnect()
}

function hasFieldError(flags: FlagItem[], fields: string[]): boolean {
  return flags.some((f) => !f.resolved && f.severity === 'error' && fields.includes(f.field))
}

function hasFieldWarning(flags: FlagItem[], fields: string[]): boolean {
  return flags.some((f) => !f.resolved && f.severity === 'warning' && fields.includes(f.field))
}

function snapshotValueText(snapshot: OCRSnapshot | null, field: keyof OCRSnapshot): string {
  if (!snapshot) return EMPTY
  const v = snapshot[field]
  if (v === null || v === undefined || v === '') return EMPTY
  if (field === 'unit_price') return formatUnitPrice(snapshot.unit_price)
  if (typeof v === 'number') return formatNumber(v)
  return String(v)
}

function ledgerValue(current: string, original?: string, unit?: string) {
  return (
    <span className="block wrap-anywhere px-0.5 py-0.5 leading-tight tabular-nums">
      <span className={original !== undefined ? 'font-medium text-slate-900' : current === EMPTY ? 'text-slate-300' : undefined}>
        {current}{unit && <span className="text-[11px] font-normal text-slate-400"> {unit}</span>}
      </span>
      {original !== undefined && (
        <span className="block text-[11px] font-normal text-slate-400 line-through">原 {original}</span>
      )}
    </span>
  )
}

interface RecordCategoryMeta {
  key: string
  productLabel: string
  specDetail: string
  unitPrice: number | null
  unit: string
}

interface CategoryGroup extends RecordCategoryMeta {
  records: WorkRecord[]
  qtySum: string
  amtSum: number
}

interface ProcessGroup {
  processType: ProcessType
  records: WorkRecord[]
  categories: CategoryGroup[]
  qtySum: string
  amtSum: number
}

interface FrozenCategoryBucket extends RecordCategoryMeta {
  recordIds: number[]
}

function resolveProductLabel(
  rec: WorkRecord,
  img: SubmissionImage | null | undefined,
): string {
  const spec = (rec.product_spec || '').trim()
  if (spec) return spec
  if (rec.process_type === 'chemao') return '车毛'
  if (rec.process_type === 'chengmao') return '称毛'
  const norm = (img?.normalized_product || '').trim()
  if (norm) return norm
  return '主加工'
}

function resolveSpecDetail(img: SubmissionImage | null | undefined): string {
  if (!img) return ''
  return (
    (img.price_field_text_raw || '').trim() ||
    (img.product_name_raw || '').trim() ||
    (img.normalized_product || '').trim() ||
    ''
  )
}

function resolveRecordCategory(
  rec: WorkRecord,
  img: SubmissionImage | null | undefined,
): RecordCategoryMeta {
  const productLabel = resolveProductLabel(rec, img)
  const specDetail = resolveSpecDetail(img)
  const unitPrice =
    rec.unit_price !== null && Number.isFinite(rec.unit_price)
      ? Number(rec.unit_price.toFixed(4))
      : null
  const unit = (rec.unit || '').trim()
  const key = `${productLabel}\u0000${specDetail}\u0000${unitPrice === null ? 'null' : unitPrice.toFixed(4)}\u0000${unit}`
  return { key, productLabel, specDetail, unitPrice, unit }
}

function summarizeRecords(list: WorkRecord[]) {
  const qtySum = summarizeQuantitiesByUnit(list)
    .map(({ unit, total }) => `${formatNumber(total)} ${unit}`).join(' + ')
  return { qtySum: qtySum || EMPTY, amtSum: sumRecordAmountsExact(list) }
}

const ledgerInput = 'h-7 w-full min-w-0 rounded border border-transparent px-1 text-xs tabular-nums focus:outline-none focus:ring-[1.5px] focus:ring-blue-600 disabled:text-slate-500'
function cellTone(error = false, warning = false) {
  if (error) return 'bg-rose-100/70 text-rose-900'
  if (warning) return 'bg-amber-50 text-amber-950'
  return 'bg-transparent text-slate-900'
}

const fold = 'relative after:absolute after:right-0 after:top-0 after:border-t-[6px] after:border-l-[6px] after:border-t-amber-500 after:border-l-transparent after:pointer-events-none'

interface DailyCellsDrawerProps {
  pin?: (field: FocusField, label: string) => React.ReactNode
  record: WorkRecord
  dateColumns: DateColumnHeader[]
  editable: boolean
  disabled?: boolean
  lowConfidenceThreshold: number
  onUpdateCell: (colIndex: number, value: number | null) => void
  pulse?: { day: number }
  onPatch?: (patch: Partial<WorkRecord>) => void
}

function DailyCellsDrawer({
  pin,
  record,
  dateColumns,
  editable,
  disabled = false,
  lowConfidenceThreshold,
  onUpdateCell,
  onPatch,
  pulse,
}: DailyCellsDrawerProps) {
  const target = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!pulse || !target.current) return
    target.current.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      target.current.animate?.([{ boxShadow: '0 0 0 2px #d97706' }, { boxShadow: 'none' }], { duration: 900 })
    }
  }, [pulse])
  const columns = useMemo(() => {
    const headers = new Map(dateColumns.map(h => [h.col_index, h]))
    const cells = new Map(record.daily_cells.map(c => [c.col_index, c]))
    const indices = new Set([...headers.keys(), ...cells.keys()])
    if (!indices.size) for (let i = 1; i <= 10; i++) indices.add(i)
    // OCR 列号为 1..10；仅明确含 0 列时转换显示序号，定位仍用原索引。
    const displayOffset = indices.has(0) ? 1 : 0
    return [...indices].sort((a, b) => a - b).map(colIndex => ({
      colIndex, columnNumber: colIndex + displayOffset, header: headers.get(colIndex), cell: cells.get(colIndex),
    }))
  }, [dateColumns, record.daily_cells])

  const dailySum = dailyTotal(record)

  const rowTotal = record.quantity
  const sumMismatch =
    dailySum !== null && dailySum !== rowTotal

  return (
    <div className="border-t border-slate-200/80 bg-slate-50/90 px-4 py-2.5">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2 text-slate-600">
          <span className="font-semibold text-slate-700">日明细（{columns.length} 日格）</span>
          <span className="text-slate-400">·</span>
          <span>
            日格合计{' '}
            <strong className={`font-semibold tabular-nums ${dailySum === null ? 'text-slate-300' : 'text-slate-900'}`}>
              {formatNumber(dailySum)}
            </strong>
          </span>
          <span className="text-slate-400">·</span>
          <span>
            行合计{' '}
            <strong className={`font-semibold tabular-nums ${rowTotal === null ? 'text-slate-300' : 'text-slate-900'}`}>
              {formatNumber(rowTotal)}
            </strong>
          </span>
          {sumMismatch && onPatch && (
            <button type="button" disabled={disabled} className="rounded bg-blue-600 px-2 py-1 text-white"
              onClick={() => onPatch({ quantity: dailySum, quantity_source: 'manual' })}>
              同步日格合计 {formatNumber(dailySum)} 到行数量
            </button>
          )}
          {sumMismatch && rowTotal !== null && (
            <span className="inline-flex items-center gap-1 rounded-md bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800">
              差值 {formatNumber(Number(((dailySum ?? 0) - (rowTotal ?? 0)).toFixed(4)))}
            </span>
          )}
        </div>
        {record.quantity_source === 'daily_sum_fallback' && (
          <span className="rounded-md bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700 ring-1 ring-blue-200">
            行合计为空，按日格合计
          </span>
        )}
      </div>

      <div className="grid grid-cols-5 gap-1.5 sm:grid-cols-10">
        {columns.map(({ colIndex, columnNumber, header, cell }) => {
          const headerText =
            header?.raw_text?.trim() ||
            (header?.day_number != null ? `${header.day_number}日` : `第 ${columnNumber} 格`)

          const suggestedDay = header?.suggested_day ?? null
          const isAltered = Boolean(cell?.is_altered)
          const isRedInk = Boolean(cell?.is_red_ink)
          const isLowConf =
            cell?.confidence !== null &&
            cell?.confidence !== undefined &&
            cell.confidence < lowConfidenceThreshold

          return (
            <div
              key={colIndex}
              ref={pulse?.day === colIndex ? target : undefined}
              data-daily-col={colIndex}
              tabIndex={!editable || isRedInk ? 0 : -1}
              className={`group/cell relative flex min-w-0 flex-col rounded-md border p-1 text-[11px] focus:ring-2 focus:ring-blue-600 ${isAltered ? fold : ''} ${
                isRedInk
                  ? 'border-dashed border-rose-300 bg-rose-50 text-rose-800'
                  : isAltered
                    ? 'border-transparent bg-white text-slate-900'
                    : isLowConf
                      ? 'border-amber-300 bg-amber-50/60 text-amber-950'
                      : 'border-slate-200 bg-white text-slate-700'
              }`}
            >
              {pin?.(`daily_cells.${colIndex}`, `日格 ${columnNumber}（${headerText.slice(0, 40)}）`)}
              <div className="mb-1 flex items-center justify-between gap-1">
                <span className="truncate font-medium text-slate-500 tabular-nums" title={headerText}>
                  {headerText}
                </span>
                {suggestedDay !== null && (
                  <span
                    title={`${headerText} → 建议 ${suggestedDay}日`}
                    className="shrink-0 rounded-md bg-amber-100 px-1 text-[11px] font-medium text-amber-800"
                  >
                    →{suggestedDay}日
                  </span>
                )}
              </div>

              {editable && !isRedInk ? (
                <input
                  type="number"
                  step="any"
                  disabled={disabled}
                  aria-label={headerText}
                  value={cell?.value ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value.trim()
                    if (raw === '') {
                      onUpdateCell(colIndex, null)
                      return
                    }
                    const n = Number(raw)
                    if (Number.isFinite(n)) onUpdateCell(colIndex, n)
                  }}
                  placeholder={EMPTY}
                  className="h-6 w-full rounded border border-transparent bg-transparent px-1 text-right text-xs tabular-nums focus:outline-none focus:ring-[1.5px] focus:ring-blue-600"
                />
              ) : (
                <div
                  className={`flex h-6 items-center justify-end px-1 text-xs font-medium tabular-nums ${
                    cell?.value == null && !cell?.raw_text?.trim()
                      ? 'text-slate-300'
                      : isRedInk ? 'text-rose-700' : 'text-slate-800'
                  }`}
                >
                  {cell?.value !== null && cell?.value !== undefined
                    ? (isRedInk ? formatUnitPrice(cell.value) : formatNumber(cell.value))
                    : cell?.raw_text?.trim() || EMPTY}
                </div>
              )}

              {isRedInk && (
                <button type="button" disabled={!onPatch || disabled} title="不计产量，点击标为产量"
                  className="rounded border border-dashed border-rose-300 bg-rose-100/60 text-[10px] text-rose-800 enabled:cursor-pointer"
                  onClick={() => onPatch?.({ daily_cells: record.daily_cells.map(c =>
                    c.col_index === colIndex ? { ...c, is_red_ink: false } : c) })}>
                  红字·单价<br />不计产量
                </button>
              )}
              {!isRedInk && isLowConf && cell?.confidence != null && (
                <span
                  className="mt-1 rounded-md bg-amber-100 px-1 py-0.5 text-center text-[11px] font-medium text-amber-800"
                >
                  低置信 {formatPercent(cell.confidence)}
                </span>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function consumeFocusTarget(
  target: FocusTarget,
  consumedSeq: { current: number | null },
  row: HTMLTableRowElement,
  input: HTMLInputElement | undefined,
  onConsumed?: () => void,
) {
  // Saving replaces temporary row IDs but preserves the request sequence.
  if (consumedSeq.current === target.seq) return
  const active = document.activeElement
  const keepEditing = target.field === 'staff_code' && row.contains(active) && isEditableKeyboardTarget(active)
  if (!keepEditing) {
    const col = dailyColumn(target.field)
    const cell = col !== null
      ? row.nextElementSibling?.querySelector<HTMLElement>(`[data-daily-col="${col}"]`)
      : target.field === 'amount' ? row.querySelector<HTMLElement>('[data-amount]') : null
    const destination = cell?.querySelector<HTMLInputElement>('input:enabled') ?? cell ?? (input && !input.disabled ? input : row)
    ;(cell ?? row).scrollIntoView({ block: 'center', inline: 'nearest' })
    destination.focus({ preventScroll: true })
    if (document.activeElement !== destination) return
    if (destination === input) input.select()
  }
  consumedSeq.current = target.seq
  onConsumed?.()
}

export function RecordTable({
  mode,
  readOnly = mode === 'readonly',
  onPinCellIssue, pinnedCellKeys,
  images,
  activeImageId,
  scope,
  records,
  onlyIssues = false,
  viewMode, onViewModeChange, allBatchRecords, pinnedRecordIds, employees,
  onImageCommand, onInsertRecord, onDuplicateRecord,
  focusTarget,
  onFocusTargetConsumed,
  selectedRecordId,
  onRowFocus,
  disabled = false,
  lowConfidenceThreshold = 0.85,
  timedOutImageIds,
  reprocessingImageId = null,
  onSelectImage,
  onUpdateRecord,
  onUpdateDailyCell,
  onToggleResolveFlag,
  onRevertRecord,
  onDeleteRecord,
  onAddRecord,
  onDeleteFailedImage,
  onReprocessImage, onApplyPriceCandidate, onOpenDuplicateSubmission,
}: RecordTableProps) {
  const [card, setCard] = useState<{ id: number; kind: WhisperKind; pulse?: { day: number } } | null>(null)
  const [localMode, setLocalMode] = useState<ViewMode>('paper')
  const grouped = (viewMode ?? localMode) === 'grouped'
  const [dailyId, setDailyId] = useState<number | null>(null)
  const [lookup, setLookup] = useState<{ id: number; field: BusinessField; above: boolean } | null>(null)
  const roster = useMemo(() => employees?.map(employee => ({ employee, ...nameKeys(employee.name) })), [employees])
  const codes = useMemo(() => new Set(employees?.map(e => e.emp_code)), [employees])
  const original = useRef<Partial<WorkRecord>>({})
  const escaped = useRef(false)
  const peek = useRef<RecordTableProps['onImageCommand']>(undefined)
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map())
  const rowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map())
  const pendingRowFocus = useRef<number | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set())
  const [revertOpenId, setRevertOpenId] = useState<number | null>(null)
  const [newProcessType, setNewProcessType] = useState<ProcessType>('main')
  const [deleteRecordTarget, setDeleteRecordTarget] = useState<WorkRecord | null>(null)
  const [deleteFailedImageTarget, setDeleteFailedImageTarget] = useState<SubmissionImage | null>(null)
  const [focusedGroupKeyRecordId, setFocusedGroupKeyRecordId] = useState<number | null>(null)
  const [frozenLayout, setFrozenLayout] = useState<Map<ProcessType, FrozenCategoryBucket[]> | null>(
    null,
  )
  const groupsRef = useRef<ProcessGroup[]>([])

  function changeView(next: ViewMode) {
    setLocalMode(next)
    onViewModeChange?.(next)
  }

  useEffect(() => {
    function toggle(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
          event.key.toLowerCase() !== 'v' || isDialogOpen()) return
      if (isEditableKeyboardTarget(event.target)) return
      event.preventDefault()
      changeView(grouped ? 'paper' : 'grouped')
    }
    document.addEventListener('keydown', toggle)
    return () => document.removeEventListener('keydown', toggle)
  })

  useEffect(() => {
    function endPeek() {
      peek.current?.('peekOrigEnd')
      peek.current = undefined
    }
    function release(event: KeyboardEvent) {
      if (event.code === 'KeyO' || event.key.toLowerCase() === 'o' || event.key === 'Alt') endPeek()
    }
    window.addEventListener('keyup', release, true)
    window.addEventListener('blur', endPeek)
    return () => {
      window.removeEventListener('keyup', release, true)
      window.removeEventListener('blur', endPeek)
      endPeek()
    }
  }, [])

  const tableEditable = mode === 'edit' && !readOnly
  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null
  const timedOutSet = useMemo(() => {
    if (!timedOutImageIds) return new Set<number>()
    return timedOutImageIds instanceof Set ? timedOutImageIds : new Set(timedOutImageIds)
  }, [timedOutImageIds])

  const imageMap = useMemo(() => {
    const map = new Map<number, SubmissionImage>()
    for (const img of images) map.set(img.id, img)
    return map
  }, [images])

  const imageIndexes = useMemo(
    () => new Map(images.map((image, index) => [image.id, index])),
    [images],
  )

  useEffect(() => {
    if (revertOpenId === null) return
    const close = () => setRevertOpenId(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || isDialogOpen()) return
      const row = rowRefs.current.get(revertOpenId)
      if (event.target instanceof HTMLElement && event.target.closest('[data-revert-popover]')) {
        row?.focus({ preventScroll: true })
      }
      close()
    }
    document.addEventListener('click', close)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [revertOpenId])

  const consumedSeq = useRef<number | null>(null)
  useEffect(() => {
    if (!focusTarget || consumedSeq.current === focusTarget.seq) return
    const row = rowRefs.current.get(focusTarget.recordId)
    if (!row || isDialogOpen()) return
    if (focusTarget.field === 'daily_cells' || dailyColumn(focusTarget.field) !== null) {
      if (dailyId !== focusTarget.recordId) {
        setDailyId(focusTarget.recordId)
        return // Wait for the target cell to mount before consuming the request.
      }
    }
    const input = tableEditable && focusTarget.field
      ? inputRefs.current.get(`${focusTarget.recordId}:${focusTarget.field}`)
      : undefined
    consumeFocusTarget(focusTarget, consumedSeq, row, input, onFocusTargetConsumed)
  }, [focusTarget, dailyId, tableEditable, onFocusTargetConsumed])

  const setInputRef = (recordId: number, field: FocusField) => (el: HTMLInputElement | null) => {
    const k = `${recordId}:${field}`
    if (el) inputRefs.current.set(k, el)
    else inputRefs.current.delete(k)
  }

  const toggleExpand = (recordId: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(recordId)) next.delete(recordId)
      else next.add(recordId)
      return next
    })
  }

  const handleToggleFlag = (record: WorkRecord, flagCode: string) => {
    if (onToggleResolveFlag) {
      onToggleResolveFlag(record.id, flagCode)
      return
    }
    if (!onUpdateRecord) return
    const current = new Set(record.resolved_flags || [])
    if (current.has(flagCode)) current.delete(flagCode)
    else current.add(flagCode)
    const nextResolved = Array.from(current)
    const nextFlags = (record.flags || []).map((f) =>
      f.code === flagCode ? { ...f, resolved: current.has(flagCode) } : f,
    )
    onUpdateRecord(record.id, { resolved_flags: nextResolved, flags: nextFlags })
  }

  const handleUpdateCell = (record: WorkRecord, colIndex: number, value: number | null) => {
    if (onUpdateDailyCell) {
      onUpdateDailyCell(record.id, colIndex, value)
      return
    }
    if (!onUpdateRecord) return
    const existing = record.daily_cells || []
    const idx = existing.findIndex((c) => c.col_index === colIndex)
    let nextCells: DailyCell[]
    if (idx >= 0) {
      nextCells = existing.map((c, i) => (i === idx ? { ...c, value } : c))
    } else {
      nextCells = [
        ...existing,
        {
          col_index: colIndex,
          value,
          is_altered: false,
          is_red_ink: false,
        },
      ]
    }
    onUpdateRecord(record.id, { daily_cells: nextCells })
  }

  // Filter records if onlyIssues is enabled
  const visibleRecords = useMemo(() => {
    if (!onlyIssues) return records
    // Finance may already have filtered records before handing them to the table.
    if (allBatchRecords && pinnedRecordIds?.size) {
      const visible = new Map(records.map(row => [row.id, row]))
      const result: WorkRecord[] = []
      for (const row of allBatchRecords) {
        const current = visible.get(row.id)
        const pinned = pinnedRecordIds.has(row.id) && (scope === 'all' || row.image_id === activeImage?.id)
        if (pinned || (current && hasUnresolvedIssue(current))) result.push(current ?? row)
        visible.delete(row.id)
      }
      for (const row of visible.values()) {
        if (pinnedRecordIds.has(row.id) || hasUnresolvedIssue(row)) result.push(row)
      }
      return result
    }
    return records.filter(row => pinnedRecordIds?.has(row.id) || hasUnresolvedIssue(row))
  }, [records, onlyIssues, pinnedRecordIds, allBatchRecords, scope, activeImage?.id])
  const displayed = useMemo(() => summarizeRecords(visibleRecords), [visibleRecords])
  const batch = allBatchRecords ?? (tableEditable && scope === 'all' && !onlyIssues ? records : undefined)
  const batchTotals = useMemo(() => batch && summarizeRecords(batch), [batch])

  // Group records by process_type in canonical order, then cluster by category key
  const activeFrozenLayout = useMemo(() => {
    if (!tableEditable || focusedGroupKeyRecordId === null || frozenLayout === null) return null
    return visibleRecords.some((r) => r.id === focusedGroupKeyRecordId) ? frozenLayout : null
  }, [tableEditable, focusedGroupKeyRecordId, frozenLayout, visibleRecords])

  const groups = useMemo<ProcessGroup[]>(() => {
    if (!grouped) {
      // Keep one stable parent even when a category or process changes.
      const paper = { key: 'paper', productLabel: '', specDetail: '', unitPrice: null, unit: '', records: visibleRecords, ...displayed }
      return [{ processType: 'main', records: visibleRecords, categories: [paper], ...displayed }]
    }
    const byProcess = new Map<ProcessType, WorkRecord[]>()
    for (const p of PROCESS_ORDER) byProcess.set(p, [])
    for (const rec of visibleRecords) {
      const p: ProcessType = PROCESS_ORDER.includes(rec.process_type) ? rec.process_type : 'main'
      byProcess.get(p)!.push(rec)
    }

    const clusterLive = (list: WorkRecord[]): CategoryGroup[] => {
      const bucketMap = new Map<string, { meta: RecordCategoryMeta; records: WorkRecord[] }>()
      for (const rec of list) {
        const img = rec.image_id !== null ? imageMap.get(rec.image_id) ?? null : null
        const meta = resolveRecordCategory(rec, img)
        let entry = bucketMap.get(meta.key)
        if (!entry) {
          entry = { meta, records: [] }
          bucketMap.set(meta.key, entry)
        }
        entry.records.push(rec)
      }
      return Array.from(bucketMap.values()).map(({ meta, records: catRecords }) => ({
        ...meta,
        records: catRecords,
        ...summarizeRecords(catRecords),
      }))
    }

    return PROCESS_ORDER.map((processType): ProcessGroup => {
      const list = byProcess.get(processType) || []
      let categories: CategoryGroup[]

      const frozenBuckets = activeFrozenLayout?.get(processType)
      if (frozenBuckets && frozenBuckets.length > 0) {
        const remainingById = new Map<number, WorkRecord>()
        for (const rec of list) remainingById.set(rec.id, rec)

        categories = []
        for (const bucket of frozenBuckets) {
          const catRecords: WorkRecord[] = []
          for (const id of bucket.recordIds) {
            const rec = remainingById.get(id)
            if (rec) {
              catRecords.push(rec)
              remainingById.delete(id)
            }
          }
          if (catRecords.length > 0) {
            categories.push({
              key: bucket.key,
              productLabel: bucket.productLabel,
              specDetail: bucket.specDetail,
              unitPrice: bucket.unitPrice,
              unit: bucket.unit,
              records: catRecords,
              ...summarizeRecords(catRecords),
            })
          }
        }
        if (remainingById.size > 0) {
          categories.push(...clusterLive(Array.from(remainingById.values())))
        }
      } else {
        categories = clusterLive(list)
      }

      const orderedRecords = categories.flatMap((cat) => cat.records)
      return {
        processType,
        records: orderedRecords,
        categories,
        ...summarizeRecords(orderedRecords),
      }
    }).filter((g) => g.records.length > 0)
  }, [visibleRecords, imageMap, activeFrozenLayout, grouped, displayed])

  // group.records follows the rendered category order, including frozen groups.
  const visibleOrder = useMemo(
    () => groups.flatMap(group => group.records),
    [groups],
  )

  // Editing a category key can remount the row when blur releases its frozen group.
  useLayoutEffect(() => {
    if (pendingRowFocus.current === null || activeFrozenLayout) return
    rowRefs.current.get(pendingRowFocus.current)?.focus()
    pendingRowFocus.current = null
  }, [activeFrozenLayout])

  const [option, setOption] = useState(-1)
  const query = lookup ? String(visibleRecords.find(r => r.id === lookup.id)?.[lookup.field] ?? '').trim().toLowerCase() : ''
  const matches = query && roster ? roster.filter(({ employee, full, initials }) =>
    employee.emp_code.toLowerCase().startsWith(query) || employee.name.toLowerCase().includes(query) ||
    full.includes(query) || initials.startsWith(query)).slice(0, 6) : []

  function selectEmployee(employee: Employee) {
    if (!lookup) return
    onUpdateRecord?.(lookup.id, { staff_code: employee.emp_code, staff_name: employee.name, workshop: employee.workshop ?? '' })
    setLookup(null)
    inputRefs.current.get(`${lookup.id}:product_spec`)?.focus()
  }

  const handleImageKey = (event: ReactKeyboardEvent<HTMLTableElement>) => {
    if (!onImageCommand || !event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing ||
        !(event.target instanceof HTMLInputElement)) return
    const command = imageKeys[event.code] ?? imageKeys[event.key.toLowerCase()]
    if (!command) return
    event.preventDefault()
    event.stopPropagation()
    if (command === 'peekOrigStart') {
      if (peek.current || event.repeat) return
      peek.current = onImageCommand
    }
    onImageCommand(command)
  }

  const handleCellKeyDown = (event: ReactKeyboardEvent<HTMLInputElement | HTMLTableRowElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return
    if (event.ctrlKey || event.metaKey) return
    const input = event.currentTarget
    const recordId = Number(input.dataset.recordId)
    const field = (input.dataset.field ?? 'staff_code') as BusinessField
    const index = visibleOrder.findIndex(row => row.id === recordId)
    if (index < 0) return
    const key = event.key
    if (!event.altKey && !event.shiftKey && matches.length && lookup?.id === recordId && lookup.field === field) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault()
        setOption((option + (key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
        return
      }
      if (key === 'Enter' && matches[option]) {
        event.preventDefault()
        selectEmployee(matches[option].employee)
        return
      }
    }
    const previous = event.code === 'KeyK' || key.toLowerCase() === 'k'
    const jump = event.altKey && (previous || event.code === 'KeyJ' || key.toLowerCase() === 'j')
    const verify = event.shiftKey && key === ' '
    if (event.altKey && !jump) return
    if (input instanceof HTMLTableRowElement && !jump && !verify) return
    if (key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (!escaped.current) {
        escaped.current = true
        setLookup(null)
        if (visibleOrder[index][field] !== original.current[field]) onUpdateRecord?.(recordId, original.current)
        if (input instanceof HTMLInputElement) input.select()
        return
      }
      if (activeFrozenLayout) pendingRowFocus.current = recordId
      input.blur()
      rowRefs.current.get(recordId)?.focus({ preventScroll: true })
      return
    }
    if (!jump && !verify && key !== 'Tab' && (event.shiftKey || !['ArrowUp', 'ArrowDown', 'Enter'].includes(key))) return
    event.preventDefault()
    event.stopPropagation()
    if (verify) {
      if (event.repeat) return
      onUpdateRecord?.(recordId, { is_verified: !visibleOrder[index].is_verified })
    }
    const backward = jump ? previous : key === 'ArrowUp' || (key === 'Tab' && event.shiftKey)
    const width = fields.length
    const size = visibleOrder.length * width
    const start = index * width + fields.indexOf(field)
    const stride = key === 'Tab' ? 1 : width
    for (let delta = stride; delta <= size; delta += stride) {
      const pos = start + (backward ? -delta : delta)
      if (key !== 'Tab' && !jump && (pos < 0 || pos >= size)) return
      const wrapped = (pos + size) % size
      const row = visibleOrder[Math.floor(wrapped / width)]
      if (jump && row.is_verified) continue
      const target = inputRefs.current.get(`${row.id}:${fields[wrapped % width]}`)
      if (!target || target.disabled) continue
      target.focus({ preventScroll: true })
      target.select()
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      return
    }
  }

  useEffect(() => {
    groupsRef.current = groups
  }, [groups])

  useEffect(() => {
    if (focusedGroupKeyRecordId !== null && activeFrozenLayout === null) {
      setFocusedGroupKeyRecordId(null)
      setFrozenLayout(null)
    }
  }, [focusedGroupKeyRecordId, activeFrozenLayout])

  const handleGroupKeyFocus = (recordId: number) => {
    if (!grouped) return
    setFocusedGroupKeyRecordId(recordId)
    setFrozenLayout((prev) => {
      if (prev !== null) return prev
      const snap = new Map<ProcessType, FrozenCategoryBucket[]>()
      for (const g of groupsRef.current) {
        snap.set(
          g.processType,
          g.categories.map((cat) => ({
            key: cat.key,
            productLabel: cat.productLabel,
            specDetail: cat.specDetail,
            unitPrice: cat.unitPrice,
            unit: cat.unit,
            recordIds: cat.records.map((r) => r.id),
          })),
        )
      }
      return snap
    })
  }



  const isProcessing = activeImage?.ocr_status === 'pending' || activeImage?.ocr_status === 'processing'
  const addButtonProps = {
    disabled: disabled || isProcessing,
    title: isProcessing ? '该原图正在识别中，完成后再编辑' : undefined,
  }
  const isTimedOut = isProcessing && timedOutSet.has(activeImage.id)
  if (scope === 'current' && isProcessing && !isTimedOut) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
        <div className="flex items-center gap-2 text-sm font-medium text-blue-700">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>识别中…</span>
        </div>
        <div className="w-full max-w-lg space-y-2.5">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex items-center gap-2">
              <div className="h-7 w-7 animate-pulse rounded-md bg-slate-100" />
              <div className="h-7 w-16 animate-pulse rounded-md bg-slate-100" />
              <div className="h-7 flex-1 animate-pulse rounded-md bg-slate-100" />
              <div className="h-7 w-20 animate-pulse rounded-md bg-slate-100" />
              <div className="h-7 w-20 animate-pulse rounded-md bg-slate-100" />
            </div>
          ))}
        </div>
      </div>
    )
  }

  // Both failure states require the same confirmation before deleting an image.
  if (scope === 'current' && activeImage && (isTimedOut || activeImage.ocr_status === 'failed')) {
    const StatusIcon = isTimedOut ? Clock : AlertCircle
    return (
      <>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <div className={`flex h-11 w-11 items-center justify-center rounded-full ${
            isTimedOut ? 'bg-amber-50 text-amber-600' : 'bg-rose-50 text-rose-600'
          }`}>
            <StatusIcon className="h-5 w-5" />
          </div>
          <p className="text-sm font-semibold text-slate-900">{isTimedOut ? '识别超时' : '识别失败'}</p>
          {!isTimedOut && activeImage.ocr_error && (
            <p className="max-w-md text-xs text-slate-500">{activeImage.ocr_error}</p>
          )}
          <div className="flex items-center gap-2">
            {tableEditable && onReprocessImage && activeImage.id > 0 && (
              <Button
                size="sm"
                variant="primary"
                disabled={disabled || reprocessingImageId === activeImage.id}
                loading={reprocessingImageId === activeImage.id}
                onClick={() => onReprocessImage(activeImage.id)}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                重新识别
              </Button>
            )}
            {tableEditable && onDeleteFailedImage && activeImage.id > 0 && (
              <Button
                size="sm"
                variant={isTimedOut ? 'outline' : 'danger'}
                disabled={disabled}
                onClick={() => setDeleteFailedImageTarget(activeImage)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除此图片
              </Button>
            )}
          </div>
        </div>

        <Modal
          open={deleteFailedImageTarget?.id === activeImage.id}
          onClose={() => setDeleteFailedImageTarget(null)}
          intent="danger"
          title="确认删除图片"
          maxWidthClass="max-w-sm"
          footer={
            <>
              <Button variant="outline" size="sm" onClick={() => setDeleteFailedImageTarget(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  if (deleteFailedImageTarget?.id === activeImage.id) onDeleteFailedImage?.(activeImage.id)
                  setDeleteFailedImageTarget(null)
                }}
              >
                确认删除
              </Button>
            </>
          }
        >
          <p className="text-sm text-slate-600">
            删除「{deleteFailedImageTarget?.original_filename}」后需重新上传。
          </p>
        </Modal>
      </>
    )
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col bg-white">
      <div className="m-1 inline-flex self-start rounded-full bg-slate-100 p-0.5 text-xs">
        {(['paper', 'grouped'] as const).map(option => (
          <button key={option} type="button" aria-pressed={grouped === (option === 'grouped')}
            className="rounded-full px-3 py-1 text-slate-600 aria-pressed:bg-white aria-pressed:font-semibold aria-pressed:text-slate-900"
            onClick={() => changeView(option)}>{option === 'paper' ? '纸面顺序' : '分类小计 (V)'}</button>
        ))}
      </div>
      <div className="flex-1 overflow-auto scroll-pl-[188px] scroll-pt-[calc(var(--thead-h)+40px)]">
        {visibleRecords.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-slate-400">
            <p className="text-sm">
              {onlyIssues ? '没有待处理的问题' : '还没有计件明细'}
            </p>
            {tableEditable && !onlyIssues && onAddRecord && (
              <Button size="xs" variant="outline" {...addButtonProps} onClick={() => onAddRecord('main')}>
                <Plus className="h-3.5 w-3.5" />
                新增一条明细
              </Button>
            )}
          </div>
        ) : (
          <table onKeyDownCapture={handleImageKey} className="w-full min-w-[640px] table-fixed border-collapse text-left text-xs">
            <thead ref={observeTableHead} className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500">
              <tr>
                <th className="sticky left-0 z-10 w-[28px] bg-slate-50 px-1 py-2 text-center" aria-label="展开明细">▸</th>
                <th className="sticky left-[28px] z-10 w-[32px] bg-slate-50 px-1 py-2 text-center">#</th>
                <th className="sticky left-[60px] z-10 w-[60px] bg-slate-50 px-1 py-2">工号</th>
                <th className="sticky left-[120px] z-10 w-[68px] bg-slate-50 px-1 py-2">姓名/车间</th>
                <th className="px-1 py-2">品名/工序</th>
                <th className="w-[70px] px-1 py-2 text-right">数量</th>
                <th className="w-[62px] px-1 py-2 text-right">单价</th>
                <th className="w-[74px] px-1 py-2 text-right">金额</th>
                <th className="w-[64px] px-1 py-2">状态</th>
                <th className="w-7 px-1 py-2 text-center" aria-label="已核对">✓</th>
                <th className="w-20 px-1 py-2 text-center">操作</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-100">
              {groups.map((group) => {
                const meta = PROCESS_META[group.processType]
                const hasMultipleCategories = group.categories.length >= 2
                const singleCat = group.categories.length === 1 ? group.categories[0] : null
                return (
                  <Fragment key={group.processType}>
                    {grouped && <tr
                      className="sticky z-[5] border-y border-slate-200/80 bg-slate-50"
                      style={{ top: 'var(--thead-h)' }}
                    >
                      <td colSpan={11} className="px-3 py-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                            <span className="text-[11px] text-slate-500 tabular-nums">
                              共 {formatNumber(group.records.length)} 条
                            </span>
                          </div>
                          {tableEditable && onAddRecord && (
                            <button
                              type="button"
                              {...addButtonProps}
                              onClick={() => onAddRecord(group.processType)}
                              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-50 cursor-pointer"
                            >
                              <Plus className="h-3 w-3" />
                              <span>新增{meta.shortLabel}</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>}

                    {/* Group Rows clustered by category */}
                    {group.categories.map((cat) => (
                      <Fragment key={cat.key}>
                        {cat.records.map((rec) => {
                          const flags = rec.flags || []
                          const manualAddition = !tableEditable && rec.ocr_snapshot === null
                          const { items, details } = getRecordStatus(rec, lowConfidenceThreshold, manualAddition)
                          const dailyOpen = dailyId === rec.id
                          const unknown = !!employees && !!rec.staff_code.trim() && !codes.has(rec.staff_code.trim())
                          const suggestions = tableEditable && lookup?.id === rec.id && matches.length > 0 && (
                            <div className={`absolute left-0 w-52 rounded border border-slate-200 bg-white p-1 shadow-lg ${lookup.above ? 'bottom-full' : 'top-full'}`}>
                              {matches.map(({ employee }, i) => (
                                <button type="button" key={employee.emp_code} tabIndex={-1}
                                  onMouseDown={e => e.preventDefault()} onClick={() => selectEmployee(employee)}
                                  className={`block w-full truncate rounded px-2 py-1 text-left hover:bg-slate-100 ${option === i ? 'bg-blue-50' : ''}`}>
                                  {employee.emp_code} · {employee.name} {employee.workshop}
                                </button>
                              ))}
                            </div>
                          )
                          const isExpanded = expandedIds.has(rec.id)
                          const isFocused = (selectedRecordId ?? focusTarget?.recordId) === rec.id
                          const amt = effectiveAmount(rec)
                          const rowImage = rec.image_id !== null ? imageMap.get(rec.image_id) : undefined
                          const isEdit = tableEditable &&
                            rowImage?.ocr_status !== 'pending' && rowImage?.ocr_status !== 'processing'
                          const imageIndex = rec.image_id !== null ? imageIndexes.get(rec.image_id) : undefined
                          const dateColumns = (rowImage ?? activeImage)?.date_columns || []

                          const evidence = rowEvidence(rec, rowImage)
                          const openCard = card?.id === rec.id ? card : null
                          const showCard = (kind: WhisperKind) => {
                            const day = kind === 'confidence' ? resolveLowConfidenceCellCol(rec) : null
                            if (kind === 'confidence') {
                              if (day != null) setDailyId(rec.id)
                              onRowFocus?.(rec.id, rec.image_id, day, true)
                            }
                            setCard({ id: rec.id, kind, pulse: day != null ? { day } : undefined })
                          }
                          const priceHint = evidence.reds.length > 1 || (evidence.arbitration?.candidates?.length ?? 0) > 1
                            ? '多候选' : ['master_rate', 'process_inferred'].includes(evidence.source ?? '') ? '推断'
                              : evidence.reds.length || evidence.candidates.length ? '单价证据' : null
                          const hints = new Map<WhisperKind, string>()
                          if (priceHint && (!hasUnresolvedIssue(rec) || isExpanded)) hints.set('price', priceHint)
                          if (rec.quantity_source === 'daily_sum_fallback') hints.set('quantity', '日格求和')
                          if (evidence.duplicates.length) hints.set('duplicate', '重复单据')
                          const statuses = [...items, ...details]
                          for (const item of statuses) {
                            const code = item.flag?.code
                            if (code === 'LOW_CONFIDENCE') item.kind = 'confidence'
                            else if (code === 'ROW_SUM_MISMATCH' || (code === 'MISSING_ROW_TOTAL' && hints.has('quantity'))) item.kind = 'quantity'
                            else if ((code === 'DUPLICATE_SHEET_NO' || code === 'DUPLICATE_SHEET') && evidence.duplicates.length) item.kind = 'duplicate'
                            else if (item.flag?.field === 'unit_price' || item.flag?.field === 'main_unit_price' || code === 'PRICE_CONFLICT') item.kind = 'price'
                            if (item.kind) hints.set(item.kind, item.label)
                          }
                          // Keep one entry point in the ledger; secondary evidence belongs in the drawer.
                          for (const [kind, label] of hints) {
                            if (!statuses.some(item => item.kind === kind)) statuses.push({ kind, label, tone: 'slate' })
                          }
                          const firstItem = statuses[0]
                          if (firstItem?.kind) hints.delete(firstItem.kind)
                          const statusTitle = `${isExpanded ? '收起问题' : '展开问题'}：${statuses.map(item => item.label).join('、')}`
                          const shortLabel = firstItem?.kind === 'confidence' ? '低置信'
                            : firstItem?.flag?.code === 'RATE_NOT_IN_MASTER' ? '未匹配'
                            : firstItem?.flag?.code === 'PRICE_CONFLICT' ? '价差'
                            : firstItem?.flag?.code === 'ROW_SUM_MISMATCH' ? '量不符'
                            : firstItem?.flag?.code === 'DUPLICATE_ENTRY' ? '疑似重复'
                            : firstItem?.label
                          const applyPrice = isEdit && !disabled && (onApplyPriceCandidate || onUpdateRecord)
                            ? (price: number) => {
                                if (onApplyPriceCandidate) onApplyPriceCandidate(rec.id, price)
                                else onUpdateRecord?.(rec.id, { unit_price: price })
                                setCard(null)
                              } : undefined

                          const pin = (field: FocusField, label: string) => {
                            if (!readOnly || !onPinCellIssue) return null
                            const pinned = pinnedCellKeys?.has(`${rec.id}:${field}`)
                            return <button type="button" aria-pressed={!!pinned} aria-label={`标注${label}`} title={pinned ? `取消标注${label}` : `标注${label}`}
                              className={`absolute right-0 top-0 z-10 cursor-pointer rounded p-0.5 focus-visible:opacity-100 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100 ${pinned ? 'bg-rose-50 text-rose-600' : 'bg-white text-slate-500 opacity-0 hover:text-rose-600'}`}
                              onClick={e => { e.stopPropagation(); onPinCellIssue(rec, field, label) }}>
                              <Pin size={12} />
                            </button>
                          }
                          const rowBg = isFocused
                            ? 'bg-blue-50'
                            : firstItem?.tone === 'rose'
                              ? 'bg-rose-50'
                              : firstItem?.tone === 'amber'
                                ? 'bg-amber-50'
                                : 'bg-white hover:bg-slate-50'

                          const staffCodeErr = unknown || hasFieldError(flags, ['staff_code'])
                          const staffCodeWarn = hasFieldWarning(flags, ['staff_code'])
                          const qtyErr = hasFieldError(flags, ['quantity'])
                          const qtyWarn = hasFieldWarning(flags, ['quantity'])
                          const priceErr = hasFieldError(flags, ['unit_price'])
                          const priceWarn = hasFieldWarning(flags, ['unit_price'])

                          const codeChanged = isCellChanged(rec, 'staff_code')
                          const nameChanged = isCellChanged(rec, 'staff_name')
                          const specChanged = isCellChanged(rec, 'product_spec')
                          const qtyChanged = isCellChanged(rec, 'quantity')
                          const priceChanged = isCellChanged(rec, 'unit_price')
                          const originalAmount = !tableEditable && rec.ocr_snapshot && (qtyChanged || priceChanged)
                            ? computePreviewAmount(rec.ocr_snapshot.quantity, rec.ocr_snapshot.unit_price)
                            : amt

                          return (
                            <Fragment key={rec.id}>
                              <tr
                                ref={(el) => {
                                  if (el) rowRefs.current.set(rec.id, el)
                                  else rowRefs.current.delete(rec.id)
                                }}
                                tabIndex={-1}
                                data-record-id={rec.id}
                                aria-selected={isFocused}
                                onFocusCapture={event => {
                                  // Programmatic issue focus must not clear the selected spotlight cell.
                                  if (focusTarget?.recordId !== rec.id || consumedSeq.current === focusTarget.seq) {
                                    onRowFocus?.(rec.id, rec.image_id)
                                  }
                                  const input = event.target
                                  if (!(input instanceof HTMLInputElement) || !input.dataset.field) return
                                  const field = input.dataset.field as BusinessField
                                  original.current = field === 'quantity'
                                    ? { quantity: rec.quantity, quantity_source: rec.quantity_source }
                                    : { [field]: rec[field] }
                                  escaped.current = false
                                  setOption(-1)
                                  if (employees && (field === 'staff_code' || field === 'staff_name')) {
                                    const bottom = input.closest('table')?.parentElement?.getBoundingClientRect().bottom ?? window.innerHeight
                                    setLookup({ id: rec.id, field, above: bottom - input.getBoundingClientRect().bottom < 160 })
                                  }
                                }}
                                onBlurCapture={event => {
                                  setLookup(null)
                                  if (focusedGroupKeyRecordId !== rec.id || event.currentTarget.contains(event.relatedTarget)) return
                                  setFocusedGroupKeyRecordId(null)
                                  setFrozenLayout(null)
                                }}
                                onInputCapture={event => {
                                  escaped.current = false
                                  setOption(-1)
                                  const input = event.target
                                  if (!lookup && employees && input instanceof HTMLInputElement) {
                                    const field = input.dataset.field
                                    if (field === 'staff_code' || field === 'staff_name') setLookup({ id: rec.id, field, above: false })
                                  }
                                }}
                                onKeyDown={(event) => {
                                  if (event.target !== event.currentTarget || !isEdit || disabled || event.nativeEvent.isComposing) return
                                  if (event.altKey || event.shiftKey) return handleCellKeyDown(event)
                                  if (event.key !== ' ' || event.ctrlKey || event.metaKey) return
                                  event.preventDefault()
                                  if (!event.repeat) {
                                    onUpdateRecord?.(rec.id, { is_verified: !rec.is_verified })
                                  }
                                }}
                                className={`h-9 align-middle transition-colors ${rowBg}`}
                              >
                                <td className={`sticky left-0 z-[1] bg-inherit px-0.5 text-center ${(tableEditable ? rec.is_manually_edited : manualAddition) ? 'shadow-[inset_2px_0_0_#818cf8]' : ''}`}>
                                  <button
                                    type="button"
                                    onClick={() => setDailyId(dailyOpen ? null : rec.id)}
                                    aria-expanded={dailyOpen}
                                    title={dailyOpen ? '收起日明细' : '展开日明细'}
                                    className={`inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors cursor-pointer ${
                                      dailyOpen
                                        ? 'bg-blue-100 text-blue-700'
                                        : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700'
                                    }`}
                                  >
                                    <CalendarDays className="h-3.5 w-3.5" />
                                  </button>
                                </td>

                                {/* # */}
                                <td className="sticky left-[28px] z-[1] bg-inherit px-0.5 text-center text-slate-500 tabular-nums">
                                  <div className="flex flex-col items-center leading-3">
                                    <span>{formatNumber(rec.row_index + 1)}</span>
                                    {scope === 'all' && rowImage && imageIndex !== undefined && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (onRowFocus) onRowFocus(rec.id, rowImage.id)
                                          else onSelectImage(rowImage.id)
                                        }}
                                        title={rowImage.sheet_no ? 'No.' + rowImage.sheet_no : undefined}
                                        className="whitespace-nowrap rounded-md bg-slate-100 px-0.5 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-blue-100 hover:text-blue-700 cursor-pointer"
                                      >
                                        图 {imageIndex + 1}
                                      </button>
                                    )}
                                  </div>
                                </td>

                                {/* 工号 staff_code */}
                                <td className="group/cell sticky left-[60px] z-[1] bg-inherit px-1 focus-within:z-20">
                                  {pin('staff_code', '工号')}
                                  {lookup?.field === 'staff_code' && suggestions}
                                  {isEdit ? (
                                    <input
                                      ref={setInputRef(rec.id, 'staff_code')}
                                      data-field="staff_code"
                                      data-record-id={rec.id}
                                      aria-label="工号"
                                      aria-invalid={staffCodeErr}
                                      autoComplete="off"
                                      onKeyDown={handleCellKeyDown}
                                      type="text"
                                      disabled={disabled}
                                      value={rec.staff_code || ''}
                                      title={unknown ? '未知工号' :
                                        codeChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'staff_code')}`
                                          : rec.staff_code || undefined
                                      }
                                      onChange={(e) =>
                                        onUpdateRecord?.(rec.id, { staff_code: e.target.value })
                                      }
                                      placeholder="工号"
                                      className={`${ledgerInput} font-mono ${cellTone(staffCodeErr, staffCodeWarn)}`}
                                    />
                                  ) : (
                                    <span className="font-mono">
                                      {ledgerValue(rec.staff_code || EMPTY, codeChanged ? snapshotValueText(rec.ocr_snapshot, 'staff_code') : undefined)}
                                    </span>
                                  )}
                                </td>

                                {/* 姓名/车间 staff_name + workshop */}
                                <td className="group/cell sticky left-[120px] z-[1] bg-inherit px-1 focus-within:z-20">
                                  {pin('staff_name', '姓名')}
                                  {lookup?.field === 'staff_name' && suggestions}
                                  {isEdit ? (
                                    <div className="space-y-0.5">
                                      <input
                                        ref={setInputRef(rec.id, 'staff_name')}
                                        data-field="staff_name"
                                        data-record-id={rec.id}
                                        aria-label="姓名"
                                        autoComplete="off"
                                        onKeyDown={handleCellKeyDown}
                                        type="text"
                                        disabled={disabled}
                                        value={rec.staff_name || ''}
                                        title={
                                          nameChanged
                                            ? `原值：${snapshotValueText(rec.ocr_snapshot, 'staff_name')}`
                                            : rec.workshop || undefined
                                        }
                                        onChange={(e) =>
                                          onUpdateRecord?.(rec.id, { staff_name: e.target.value })
                                        }
                                        placeholder="姓名(选填)"
                                        className={`${ledgerInput} ${cellTone()}`}
                                      />
                                    </div>
                                  ) : (
                                    <span title={rec.workshop || undefined}>
                                      {ledgerValue(rec.staff_name || EMPTY, nameChanged ? snapshotValueText(rec.ocr_snapshot, 'staff_name') : undefined)}
                                    </span>
                                  )}
                                </td>

                                {/* 品名/工序 product_spec */}
                                <td className="group/cell relative px-1">
                                  {pin('product_spec', '品名/工序')}
                                  <div className="flex items-center gap-0.5">
                                  {isEdit && onUpdateRecord ? (
                                    <select aria-label="工序和行操作" disabled={disabled} value={rec.process_type}
                                      className="w-9 shrink-0 cursor-pointer appearance-none rounded bg-transparent text-center text-[11px] text-slate-600 hover:bg-slate-100 focus:ring-blue-600"
                                      title={`${PROCESS_META[rec.process_type].shortLabel} · 切换工序或操作行`}
                                      onChange={e => {
                                        const action = e.target.value
                                        if (action === 'above' || action === 'below') onInsertRecord?.(rec.id, action)
                                        else if (action === 'duplicate') onDuplicateRecord?.(rec.id)
                                        else onUpdateRecord(rec.id, {
                                          process_type: action as ProcessType,
                                          section: action === 'main' ? 'upper_main' : 'bottom_process',
                                        })
                                      }}>
                                      {PROCESS_ORDER.map(p => <option key={p} value={p}>{PROCESS_META[p].shortLabel}</option>)}
                                      {onInsertRecord && <option value="above">上方插行</option>}
                                      {onInsertRecord && <option value="below">下方插行</option>}
                                      {onDuplicateRecord && <option value="duplicate">复制本行</option>}
                                    </select>
                                  ) : !grouped && <span className="shrink-0 text-[11px] text-slate-500">{PROCESS_META[rec.process_type].shortLabel}</span>}
                                  {isEdit ? (
                                    <input
                                      ref={setInputRef(rec.id, 'product_spec')}
                                      data-field="product_spec"
                                      data-record-id={rec.id}
                                      aria-label="品名/规格"
                                      onKeyDown={handleCellKeyDown}
                                      type="text"
                                      disabled={disabled}
                                      value={rec.product_spec || ''}
                                      title={
                                        specChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'product_spec')}`
                                          : undefined
                                      }
                                      onFocus={() => handleGroupKeyFocus(rec.id)}
                                      onChange={(e) =>
                                        onUpdateRecord?.(rec.id, { product_spec: e.target.value })
                                      }
                                      placeholder="品名/规格"
                                      className={`${ledgerInput} ${cellTone()}`}
                                    />
                                  ) : (
                                    ledgerValue(rec.product_spec || EMPTY, specChanged ? snapshotValueText(rec.ocr_snapshot, 'product_spec') : undefined)
                                  )}
                                  </div>
                                </td>

                                {/* 数量 quantity + unit */}
                                <td className={`group/cell relative px-1 text-right ${rec.is_altered ? fold : ''}`}>
                                  {pin('quantity', '数量')}
                                  {isEdit ? (
                                    <div className="flex items-center justify-end gap-1">
                                      <input
                                        ref={setInputRef(rec.id, 'quantity')}
                                        data-field="quantity"
                                        data-record-id={rec.id}
                                        aria-label="数量"
                                        onKeyDown={handleCellKeyDown}
                                        type="number"
                                        step="any"
                                        disabled={disabled}
                                        value={rec.quantity ?? ''}
                                        title={
                                          qtyChanged
                                            ? `原值：${snapshotValueText(rec.ocr_snapshot, 'quantity')}`
                                            : undefined
                                        }
                                        onChange={(e) => {
                                          const raw = e.target.value.trim()
                                          if (raw === '') {
                                            onUpdateRecord?.(rec.id, { quantity: null })
                                            return
                                          }
                                          const n = Number(raw)
                                          if (Number.isFinite(n)) {
                                            onUpdateRecord?.(rec.id, {
                                              quantity: n,
                                              quantity_source: 'manual',
                                            })
                                          }
                                        }}
                                        placeholder="0"
                                        className={`${ledgerInput} text-right ${cellTone(qtyErr, qtyWarn)}`}
                                      />
                                      <span className="shrink-0 text-[11px] text-slate-400">
                                        {rec.unit || '条'}
                                      </span>
                                    </div>
                                  ) : (
                                    ledgerValue(
                                      formatNumber(rec.quantity),
                                      qtyChanged ? snapshotValueText(rec.ocr_snapshot, 'quantity') : undefined,
                                      rec.quantity === null ? undefined : rec.unit || '条',
                                    )
                                  )}
                                </td>

                                {/* 单价 unit_price */}
                                <td className="group/cell relative px-1 text-right">
                                  {pin('unit_price', '单价')}
                                  {isEdit ? (
                                    <input
                                      ref={setInputRef(rec.id, 'unit_price')}
                                      data-field="unit_price"
                                      data-record-id={rec.id}
                                      aria-label="单价"
                                      onKeyDown={handleCellKeyDown}
                                      type="number"
                                      step="any"
                                      disabled={disabled}
                                      value={rec.unit_price ?? ''}
                                      title={
                                        priceChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'unit_price')}`
                                          : undefined
                                      }
                                      onFocus={() => handleGroupKeyFocus(rec.id)}
                                      onChange={(e) => {
                                        const raw = e.target.value.trim()
                                        if (raw === '') {
                                          onUpdateRecord?.(rec.id, { unit_price: null })
                                          return
                                        }
                                        const n = Number(raw)
                                        if (Number.isFinite(n)) {
                                          onUpdateRecord?.(rec.id, { unit_price: n })
                                        }
                                      }}
                                      placeholder="0.00"
                                      className={`${ledgerInput} text-right ${cellTone(priceErr, priceWarn)}`}
                                    />
                                  ) : (
                                    ledgerValue(formatUnitPrice(rec.unit_price), priceChanged ? snapshotValueText(rec.ocr_snapshot, 'unit_price') : undefined)
                                  )}
                                </td>

                                {/* 金额 amount */}
                                <td data-amount="" tabIndex={-1} className={`group/cell relative wrap-anywhere px-1 text-right font-semibold tabular-nums focus:ring-2 focus:ring-inset focus:ring-blue-600 ${amt === null ? 'text-slate-300' : 'text-slate-900'}`}>
                                  {pin('amount', '金额')}
                                  {originalAmount === amt ? formatMoney(amt) : ledgerValue(formatMoney(amt), formatMoney(originalAmount))}
                                </td>

                                {/* Most severe issue first, with all details in the drawer. */}
                                <td className="px-0.5">
                                  {manualAddition && <Badge tone="violet" size="xs">手增</Badge>}
                                  {firstItem && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        if (!isExpanded || !firstItem.kind || openCard?.kind === firstItem.kind) toggleExpand(rec.id)
                                        if (firstItem.kind && openCard?.kind !== firstItem.kind) showCard(firstItem.kind)
                                        else setCard(null)
                                      }}
                                      aria-expanded={isExpanded}
                                      title={statusTitle}
                                      aria-label={statusTitle}
                                      className="flex w-full cursor-pointer items-center gap-0.5 rounded-md whitespace-nowrap focus-visible:ring-2 focus-visible:ring-blue-600"
                                    >
                                      <Badge tone={firstItem.tone} size="xs" className="min-w-0 px-0.5!">
                                        <span className="truncate">{shortLabel}</span>
                                      </Badge>
                                      {statuses.length > 1 && (
                                        <span className="shrink-0 text-[11px] text-slate-600 tabular-nums">
                                          +{formatNumber(statuses.length - 1)}
                                        </span>
                                      )}
                                    </button>
                                  )}
                                </td>

                                {/* ✓ is_verified */}
                                <td className="px-1 text-center">
                                  {isEdit ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        onUpdateRecord?.(rec.id, { is_verified: !rec.is_verified })
                                      }
                                      disabled={disabled}
                                      aria-pressed={rec.is_verified}
                                      title={rec.is_verified ? '取消已核对' : '标为已核对'}
                                      className={`inline-flex h-5 w-5 items-center justify-center rounded-md border transition-colors cursor-pointer ${
                                        rec.is_verified
                                          ? 'border-emerald-500 bg-emerald-500 text-white'
                                          : 'border-slate-300 bg-white text-transparent hover:border-emerald-400'
                                      }`}
                                    >
                                      <Check className="h-3.5 w-3.5" />
                                    </button>
                                  ) : (
                                    <span
                                      className={`inline-flex h-5 w-5 items-center justify-center rounded-md ${
                                        rec.is_verified
                                          ? 'bg-emerald-100 text-emerald-700'
                                          : 'bg-slate-100 text-slate-300'
                                      }`}
                                    >
                                      <Check className="h-3.5 w-3.5" />
                                    </span>
                                  )}
                                </td>

                                {/* 操作: Note, Revert, Delete */}
                                <td className="px-1 text-center">
                                  <div className="relative flex items-center justify-center gap-0.5">
                                    <NotePopover
                                      value={rec.note}
                                      editable={isEdit}
                                      disabled={disabled}
                                      onSave={(next) => onUpdateRecord?.(rec.id, { note: next })}
                                    />

                                    {isEdit && rec.ocr_snapshot && rec.is_manually_edited && onRevertRecord && (
                                      <div className="relative">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            setRevertOpenId(revertOpenId === rec.id ? null : rec.id)
                                          }}
                                          disabled={disabled}
                                          aria-expanded={revertOpenId === rec.id}
                                          title="还原"
                                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-amber-50 hover:text-amber-700 cursor-pointer"
                                        >
                                          <RotateCcw className="h-3.5 w-3.5" />
                                        </button>
                                        {revertOpenId === rec.id && (
                                          <div
                                            data-revert-popover
                                            onClick={(e) => e.stopPropagation()}
                                            className="absolute right-0 top-7 z-30 w-44 rounded-lg border border-slate-200 bg-white p-2.5 text-left shadow-sm"
                                          >
                                            <p className="mb-2 text-[11px] text-slate-600">
                                              还原为识别值？
                                            </p>
                                            <div className="flex justify-end gap-1.5">
                                              <button
                                                type="button"
                                                onClick={() => setRevertOpenId(null)}
                                                className="rounded-md px-2 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100 cursor-pointer"
                                              >
                                                取消
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  onRevertRecord(rec.id)
                                                  setRevertOpenId(null)
                                                }}
                                                className="rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-700 cursor-pointer"
                                              >
                                                还原
                                              </button>
                                            </div>
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    {isEdit && onDeleteRecord && (
                                      <button
                                        type="button"
                                        disabled={disabled}
                                        onClick={() => setDeleteRecordTarget(rec)}
                                        title="删除此行"
                                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40 cursor-pointer"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>

                              {(isExpanded || dailyOpen || openCard) && (
                                <tr
                                onFocusCapture={event => {
                                  const col = event.target.closest<HTMLElement>('[data-daily-col]')?.dataset.dailyCol
                                  onRowFocus?.(rec.id, rec.image_id, col == null ? null : Number(col))
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                                    setCard(null)
                                    rowRefs.current.get(rec.id)?.focus()
                                  }
                                }}
                              >
                                  <td colSpan={11} className="p-0">
                                    {isExpanded && <RecordIssues
                                      items={[...items, ...details]}
                                      onToggleFlag={isEdit && !disabled
                                        ? (code) => handleToggleFlag(rec, code)
                                        : undefined}
                                      onApplyPrice={applyPrice}
                                    />}
                                    {isExpanded && hints.size > 0 && (
                                      <div className="flex flex-wrap gap-1 px-3 py-1">
                                        {[...hints].map(([kind, label]) => (
                                          <button key={kind} type="button" aria-expanded={openCard?.kind === kind}
                                            className="cursor-pointer rounded bg-slate-100 px-1 text-[11px] text-slate-600 hover:text-blue-700 focus-visible:ring-2 focus-visible:ring-blue-600"
                                            onClick={() => openCard?.kind === kind ? setCard(null) : showCard(kind)}>{label}</button>
                                        ))}
                                      </div>
                                    )}
                                    {(isExpanded || openCard) && <EmployeeSuggestions record={withProcessLabels(rec)}
                                      onApply={isEdit && !disabled && onUpdateRecord ? s => onUpdateRecord(rec.id, {
                                        staff_code: s.emp_code, staff_name: s.name, workshop: s.workshop ?? rec.workshop,
                                        ...(s.process_type && PROCESS_ORDER.includes(s.process_type) && {
                                          process_type: s.process_type,
                                          section: s.process_type === 'main' ? 'upper_main' : 'bottom_process',
                                        }),
                                      }) : undefined}
                                    />}
                                    {openCard && <WhisperCard kind={openCard.kind} record={rec} evidence={evidence} imageIndex={imageIndex}
                                      onLocate={() => showCard('confidence')} onClose={() => setCard(null)}
                                      onOpenDuplicateSubmission={onOpenDuplicateSubmission} onPrice={applyPrice}
                                      onQuantity={isEdit && !disabled && onUpdateRecord ? quantity => {
                                        if (quantity === rec.quantity && flags.some(f => f.code === 'ROW_SUM_MISMATCH' && !f.resolved)) {
                                          handleToggleFlag(rec, 'ROW_SUM_MISMATCH')
                                        } else onUpdateRecord(rec.id, { quantity, quantity_source: 'manual' })
                                        setCard(null)
                                      } : undefined}
                                    />}
                                    {dailyOpen && <DailyCellsDrawer
                                      pin={pin}
                                      pulse={openCard?.pulse}
                                      onPatch={isEdit && onUpdateRecord ? patch => onUpdateRecord(rec.id, patch) : undefined}
                                      record={rec}
                                      dateColumns={dateColumns}
                                      editable={isEdit}
                                      disabled={disabled}
                                      lowConfidenceThreshold={lowConfidenceThreshold}
                                      onUpdateCell={(colIndex, val) =>
                                        handleUpdateCell(rec, colIndex, val)
                                      }
                                    />}
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          )
                        })}

                        {/* Per-Category Subtotal Row (when 2+ distinct categories exist in this process group) */}
                        {hasMultipleCategories && (
                          <tr className="border-t border-slate-200/70 bg-blue-50/40 text-[11px] font-medium text-slate-700">
                            <td colSpan={5} className="wrap-anywhere px-3 py-1.5 text-right text-slate-600">
                              <span>小计 · {cat.productLabel}</span>
                              {cat.specDetail && cat.specDetail !== cat.productLabel && (
                                <span className="ml-1 font-normal text-slate-400">
                                  ({cat.specDetail})
                                </span>
                              )}
                              <span className="ml-1 text-slate-500">（{formatNumber(cat.records.length)} 条）</span>
                            </td>
                            <td className="wrap-anywhere px-1 py-1.5 text-right tabular-nums text-slate-900">
                              {cat.qtySum}
                            </td>
                            <td className={`wrap-anywhere px-1 py-1.5 text-right tabular-nums ${cat.unitPrice === null ? 'text-slate-300' : 'text-slate-700'}`}>
                              {formatUnitPrice(cat.unitPrice)}
                            </td>
                            <td className={`wrap-anywhere px-1 py-1.5 text-right font-semibold tabular-nums ${cat.amtSum === null ? 'text-slate-300' : 'text-slate-900'}`}>
                              {formatMoney(cat.amtSum)}
                            </td>
                            <td colSpan={3} />
                          </tr>
                        )}
                      </Fragment>
                    ))}

                    {grouped && <tr className="border-t border-slate-200/80 bg-slate-50/70 text-[11px] font-semibold text-slate-700">
                      <td colSpan={5} className="wrap-anywhere px-3 py-1.5 text-right text-slate-500">
                        {singleCat ? (
                          <>
                            <span>
                              {meta.shortLabel}小计
                              {singleCat.productLabel !== meta.shortLabel
                                ? ` · ${singleCat.productLabel}`
                                : ''}
                            </span>
                            {singleCat.specDetail &&
                              singleCat.specDetail !== singleCat.productLabel && (
                                <span className="ml-1 font-normal text-slate-400">
                                  ({singleCat.specDetail})
                                </span>
                              )}
                            <span>（{formatNumber(group.records.length)} 条）</span>
                          </>
                        ) : (
                          <>
                            {meta.shortLabel}小计（{formatNumber(group.records.length)} 条）
                          </>
                        )}
                      </td>
                      <td className="wrap-anywhere px-1 py-1.5 text-right tabular-nums text-slate-900">
                        {group.qtySum}
                      </td>
                      <td className={`wrap-anywhere px-1 py-1.5 text-right tabular-nums ${singleCat?.unitPrice == null ? 'text-slate-300' : 'text-slate-700'}`}>
                        {singleCat ? formatUnitPrice(singleCat.unitPrice) : null}
                      </td>
                      <td className={`wrap-anywhere px-1 py-1.5 text-right tabular-nums ${group.amtSum === null ? 'text-slate-300' : 'text-slate-900'}`}>
                        {formatMoney(group.amtSum)}
                      </td>
                      <td colSpan={3} />
                    </tr>}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Bottom footer: Add record & grand totals */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-2">
          {tableEditable && onAddRecord && (
            <>
              <select
                value={newProcessType}
                onChange={(e) => setNewProcessType(e.target.value as ProcessType)}
                className="h-7 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
              >
                <option value="main">主加工</option>
                <option value="chemao">车毛</option>
                <option value="chengmao">称毛</option>
              </select>
              <Button
                size="xs"
                variant="outline"
                {...addButtonProps}
                onClick={() => onAddRecord(newProcessType)}
              >
                <Plus className="h-3.5 w-3.5" />
                新增记录
              </Button>
            </>
          )}
        </div>

        <div className="flex flex-1 justify-between gap-3 text-slate-600 tabular-nums">
          <div>当前显示（{visibleRecords.length} 条）：<strong>{formatMoney(displayed.amtSum)}</strong>
            <div>{displayed.qtySum}</div>
          </div>
          <div className="text-right">整批总额：<strong>{formatMoney(batchTotals?.amtSum)}</strong>
            <div>{batchTotals?.qtySum ?? EMPTY}</div>
          </div>
        </div>
      </div>

      {/* Delete record confirmation modal */}
      <Modal
        open={deleteRecordTarget !== null}
        onClose={() => setDeleteRecordTarget(null)}
        intent="danger"
        title="确认删除明细行"
        maxWidthClass="max-w-sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setDeleteRecordTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => {
                if (deleteRecordTarget && onDeleteRecord) {
                  onDeleteRecord(deleteRecordTarget.id)
                }
                setDeleteRecordTarget(null)
              }}
            >
              确认删除
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-600">
          确定删除工号「<span className="font-mono tabular-nums">{deleteRecordTarget?.staff_code || EMPTY}</span>」
          {deleteRecordTarget?.staff_name ? `（${deleteRecordTarget.staff_name}）` : ''}
          的计件明细行吗？
        </p>
      </Modal>
    </div>
  )
}
