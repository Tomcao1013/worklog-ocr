import { useState } from 'react'
import type {
  ReviewAnnotation,
  ReviewEventOut,
  SubmissionImage,
  SubmissionStatus,
  WorkRecord,
} from '../../api/types'
import { formatDateTime, STATUS_META } from '../../utils/format'
import { Badge, type BadgeTone } from '../ui/Badge'

export interface ReviewTimelineProps {
  events: ReviewEventOut[]
  images?: SubmissionImage[]
  records?: WorkRecord[]
  onFocusAnnotation?: (ann: ReviewAnnotation) => void
  onClose?: () => void
}

const ACTION_META: Record<
  ReviewEventOut['action'],
  { label: string; tone: BadgeTone; dotClass: string }
> = {
  submit: {
    label: '提交审核',
    tone: 'blue',
    dotClass: 'bg-blue-500 ring-blue-100',
  },
  approve: {
    label: '审核通过',
    tone: 'emerald',
    dotClass: 'bg-emerald-500 ring-emerald-100',
  },
  reject: {
    label: '退回修改',
    tone: 'rose',
    dotClass: 'bg-rose-500 ring-rose-100',
  },
  reopen: {
    label: '撤销重开',
    tone: 'amber',
    dotClass: 'bg-amber-500 ring-amber-100',
  },
}

const FIELD_LABELS: Record<string, string> = {
  staff_code: '工号',
  emp_label_raw: '工号/标签',
  staff_name: '姓名',
  product_spec: '产品规格',
  process_type: '工序',
  quantity: '数量',
  unit: '单位',
  unit_price: '单价',
  amount: '金额',
  daily_cells: '逐日明细',
  sheet_no: '单号',
  date_month: '月份',
  workshop: '车间',
  totals: '合计',
  confidence: '置信度',
  image: '原图',
  main_unit_price: '主单价',
  normalized_product: '品名/规格',
  ocr_status: '识别状态',
  process_sums: '工序合计',
  upper_grand_total: '底部总计',
}

function getStatusMeta(status: string): { label: string; tone: BadgeTone } {
  if (status in STATUS_META) {
    return STATUS_META[status as SubmissionStatus]
  }
  return { label: status, tone: 'slate' }
}

export function formatAnnotationPrefix(
  ann: ReviewAnnotation,
  images?: SubmissionImage[],
  records?: WorkRecord[],
): string {
  const parts: string[] = []
  if (ann.image_id != null) {
    const index = images?.findIndex((image) => image.id === ann.image_id) ?? -1
    parts.push(index >= 0 ? `图 ${index + 1}` : `图#${ann.image_id}`)
  }
  if (ann.record_id != null) {
    const record = records?.find((row) => row.id === ann.record_id)
    parts.push(record ? `第 ${record.row_index + 1} 行` : `记录#${ann.record_id}`)
  }
  if (ann.field && FIELD_LABELS[ann.field]) parts.push(FIELD_LABELS[ann.field])
  return parts.join(' · ')
}

export function ReviewTimeline({ events, images, records, onFocusAnnotation, onClose }: ReviewTimelineProps) {
  const [hidden, setHidden] = useState(false)
  if (hidden) return <button type="button" className="text-xs" onClick={() => setHidden(false)}>展开审核记录</button>

  const ordered = [...events].sort((a, b) => {
    const ta = new Date(a.created_at).getTime()
    const tb = new Date(b.created_at).getTime()
    return tb - ta || b.id - a.id
  })

  return (
    <aside aria-label="审核流转记录" className="fixed right-0 top-[var(--app-header-height,56px)] bottom-0 z-40 w-[360px] max-w-full overflow-y-auto border-l border-slate-200 bg-white px-4 pb-4 shadow-lg">
      <div className="sticky top-0 z-10 flex items-center justify-between bg-white py-3 text-sm font-semibold text-slate-800">
        审核流转记录
        <button type="button" className="rounded px-2 py-1 text-xs text-slate-600 hover:bg-slate-100" onClick={onClose ?? (() => setHidden(true))}>收起</button>
      </div>
      {!events.length && <p className="text-xs text-slate-500">暂无审核记录</p>}
      <ol className="relative ml-1 space-y-3 border-l border-slate-200 pl-4 wrap-anywhere">
      {ordered.map((ev) => {
        const actionMeta = ACTION_META[ev.action]
        const fromMeta = getStatusMeta(ev.from_status)
        const toMeta = getStatusMeta(ev.to_status)
        const annotations = ev.annotations || []

        return (
          <li key={ev.id} className="relative">
            <span
              className={`absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full ring-4 ${actionMeta.dotClass}`}
            />
            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={actionMeta.tone} size="xs">
                    <span>{actionMeta.label}</span>
                  </Badge>
                  <span className="text-xs font-medium text-slate-800">{ev.actor_name}</span>
                  <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                    <Badge tone={fromMeta.tone} size="xs">
                      {fromMeta.label}
                    </Badge>
                    <span>→</span>
                    <Badge tone={toMeta.tone} size="xs">
                      {toMeta.label}
                    </Badge>
                  </span>
                </div>
                <span className="text-[11px] text-slate-400 tabular-nums">
                  {formatDateTime(ev.created_at)}
                </span>
              </div>

              {ev.comment && (
                <p className="mt-1.5 text-xs text-slate-700 whitespace-pre-wrap">
                  {ev.comment}
                </p>
              )}

              {annotations.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {annotations.map((ann, idx) => {
                    const prefix = formatAnnotationPrefix(ann, images, records)
                    const label = prefix ? `${prefix}：${ann.message}` : ann.message
                    if (onFocusAnnotation) {
                      return (
                        <button
                          key={`${ev.id}-${idx}`}
                          type="button"
                          onClick={() => {
                            onFocusAnnotation(ann)
                            onClose?.()
                          }}
                          title={label}
                          className="inline-flex max-w-full items-center gap-1 rounded-md border border-rose-200 bg-rose-50/70 px-2 py-0.5 text-left text-[11px] text-rose-800 transition-colors hover:border-rose-300 hover:bg-rose-100 cursor-pointer"
                        >
                          {prefix && (
                            <span className="shrink-0 font-medium text-rose-700">{prefix}：</span>
                          )}
                          <span className="truncate">{ann.message}</span>
                        </button>
                      )
                    }
                    return (
                      <span
                        key={`${ev.id}-${idx}`}
                        title={label}
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-rose-200 bg-rose-50/70 px-2 py-0.5 text-[11px] text-rose-800"
                      >
                        {prefix && (
                          <span className="shrink-0 font-medium text-rose-700">{prefix}：</span>
                        )}
                        <span className="truncate">{ann.message}</span>
                      </span>
                    )
                  })}
                </div>
              )}
            </div>
          </li>
        )
      })}
      </ol>
    </aside>
  )
}
