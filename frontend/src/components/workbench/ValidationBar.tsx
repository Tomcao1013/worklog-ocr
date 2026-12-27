import { ChevronDown, ChevronUp } from 'lucide-react'
import type { SubmissionImage, ValidationSummary, WorkRecord } from '../../api/types'
import { formatNumber } from '../../utils/format'
import { computeFiveStateBreakdown } from '../../utils/conflictMerge'

export type ViewScope = 'current' | 'all'
export type AdminRecordFilter = 'all' | 'edited' | 'issues'

export interface ValidationBarProps {
  validation: ValidationSummary
  imageCount: number
  scope: ViewScope
  onScopeChange: (scope: ViewScope) => void
  currentImageRecordCount: number
  totalRecordCount: number
  readOnly?: boolean
  // Issue filtering & navigation
  onlyIssues?: boolean
  onToggleOnlyIssues?: () => void
  issueCount?: number
  activeIssueIndex?: number
  onPrevIssue?: () => void
  onNextIssue?: () => void
  // Finance edit mode helpers
  verifiedCount?: number
  visibleRecordCount?: number
  displayedRecords?: readonly WorkRecord[]
  images?: readonly SubmissionImage[]
  onVerifyDisplayed?: (ids: number[], verified: boolean) => void
  disabledReason?: string
  onVerifyAll?: () => void
  priceNoticeSlot?: React.ReactNode
  // Admin readonly filter
  adminFilter?: AdminRecordFilter
  onAdminFilterChange?: (filter: AdminRecordFilter) => void
  editedCount?: number
  adminIssueCount?: number
}

export function ValidationBar({
  validation,
  imageCount,
  scope,
  onScopeChange,
  currentImageRecordCount,
  totalRecordCount,
  readOnly = false,
  onlyIssues = false,
  onToggleOnlyIssues,
  issueCount = 0,
  activeIssueIndex = -1,
  onPrevIssue,
  onNextIssue,
  verifiedCount: suppliedVerified = 0,
  visibleRecordCount: suppliedVisible = 0,
  displayedRecords,
  images,
  onVerifyDisplayed,
  disabledReason,
  onVerifyAll,
  priceNoticeSlot,
  adminFilter = 'all',
  onAdminFilterChange,
  editedCount = 0,
  adminIssueCount = 0,
}: ValidationBarProps) {
  const visibleRecordCount = displayedRecords?.length ?? suppliedVisible
  const verifiedCount = displayedRecords?.filter(r => r.is_verified).length ?? suppliedVerified
  const states = !disabledReason && displayedRecords?.every(row => Array.isArray(row.resolved_flags))
    ? computeFiveStateBreakdown([...displayedRecords]) : null
  const breakdown = `系统无异常 ${states?.systemClean ?? '—'} · 人工已核对 ${states?.manualVerified ?? '—'} · 异常已确认 ${states?.issuesConfirmed ?? '—'} · 待确认 ${states?.pendingConfirm ?? '—'} · 阻断错误 ${states?.blockingErrors ?? '—'}`
  const verificationHint = `${breakdown}\n按当前显示行统计。人工已核对仅计已标记且有人工修改或新增的行；系统无异常不代表人工核对。`
  const activeOcrImageIds = new Set(images
    ?.filter(image => image.ocr_status === 'pending' || image.ocr_status === 'processing')
    .map(image => image.id))
  const eligible = displayedRecords?.filter(r =>
    (r.image_id === null || !activeOcrImageIds.has(r.image_id)) &&
    r.staff_code.trim() && r.staff_name.trim() &&
    r.quantity !== null && Number.isFinite(r.quantity) && r.quantity >= 0 &&
    (r.unit_price == null || (Number.isFinite(r.unit_price) && r.unit_price >= 0)) &&
    !r.flags.some(f => !f.resolved && f.severity === 'error'),
  )
  const allVerified = eligible
    ? eligible.length > 0 && eligible.every(r => r.is_verified)
    : visibleRecordCount > 0 && verifiedCount === visibleRecordCount
  const targets = eligible?.filter(r => r.is_verified === allVerified)
  const errorCount = validation.error_count
  const count = targets?.length ?? (allVerified ? visibleRecordCount : visibleRecordCount - verifiedCount)
  // The legacy callback cannot restrict writes to a subset of rows.
  const scopeUnknown = !targets && (onlyIssues || errorCount > 0)
  const verify = targets
    ? onVerifyDisplayed && (() => onVerifyDisplayed(targets.map(r => r.id), !allVerified))
    : onVerifyAll
  const unresolvedWarningCount = validation.unresolved_warning_count
  const warningCount = validation.warning_count

  return (
    <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-200 bg-slate-50/80 px-2 py-1 whitespace-nowrap">
      {/* Left: scope switch & issue filter */}
      <div className="flex items-center gap-1">
        {imageCount >= 2 ? (
          <div className="inline-flex rounded-md border border-slate-200 bg-white p-0.5 text-xs">
            <button
              type="button"
              aria-pressed={scope === 'current'}
              onClick={() => onScopeChange('current')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer tabular-nums ${
                scope === 'current' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              当前图 ({formatNumber(currentImageRecordCount)})
            </button>
            <button
              type="button"
              aria-pressed={scope === 'all'}
              onClick={() => onScopeChange('all')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer tabular-nums ${
                scope === 'all' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              全部 ({formatNumber(totalRecordCount)})
            </button>
          </div>
        ) : (
          <span className="text-xs font-medium text-slate-600 tabular-nums">
            明细记录 ({formatNumber(totalRecordCount)})
          </span>
        )}

        {!readOnly && onToggleOnlyIssues && (
          <button
            type="button"
            aria-pressed={onlyIssues}
            onClick={onToggleOnlyIssues}
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-0.5 text-xs font-medium transition-colors cursor-pointer tabular-nums ${
              onlyIssues
                ? 'border-amber-500 bg-amber-500 text-white'
                : 'border-slate-200 bg-white text-slate-600 hover:border-amber-300 hover:text-amber-800'
            }`}
          >
            <span>仅看异常</span>
            {issueCount > 0 && <span>({formatNumber(issueCount)})</span>}
          </button>
        )}
      </div>

      {/* Right: backend validation counts, jump controls, actions */}
      {!readOnly ? (
        <div className="flex flex-wrap items-center gap-1">
          <div className="flex items-center gap-1 text-xs text-slate-600">
            <span className="cursor-help tabular-nums" title={verificationHint} aria-description={verificationHint} tabIndex={0}>
              核对标记 {disabledReason ? '—' : <><strong className="font-semibold text-slate-900">{formatNumber(verifiedCount)}</strong>/{formatNumber(visibleRecordCount)}</>}
            </span>
            {(visibleRecordCount > 0 || disabledReason) && verify && (
              <button
                type="button"
                disabled={!!disabledReason || scopeUnknown || count <= 0}
                title={disabledReason ?? (scopeUnknown ? '无法确定可核对范围，请逐行核对' : undefined)}
                onClick={verify}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span>{allVerified ? '取消全部已核对' : '全部标为已核对'} ({disabledReason || scopeUnknown ? '—' : formatNumber(count)} 条)</span>
              </button>
            )}
          </div>

          {errorCount > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700 tabular-nums"
            >
              <span>{formatNumber(errorCount)} 处阻断错误</span>
            </span>
          )}

          {(unresolvedWarningCount > 0 || warningCount > 0) && (
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium tabular-nums ${
                unresolvedWarningCount > 0
                  ? 'border-amber-300 bg-amber-50 text-amber-800'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-700'
              }`}
            >
              <span>
                {unresolvedWarningCount > 0
                  ? `${formatNumber(unresolvedWarningCount)} 待确认`
                  : `${formatNumber(warningCount)} 已确认`}
              </span>
            </span>
          )}

          {issueCount > 0 && (onPrevIssue || onNextIssue) && (
            <div className="inline-flex items-center rounded-md border border-slate-200 bg-white text-xs">
              <button
                type="button"
                onClick={onPrevIssue}
                aria-label="上一处问题" aria-keyshortcuts="Alt+ArrowUp"
                title="上一处 (Alt+↑)"
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
              <span className="border-x border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-500 tabular-nums">
                {formatNumber(activeIssueIndex >= 0 ? activeIssueIndex + 1 : 0)}/{formatNumber(issueCount)}
              </span>
              <button
                type="button"
                onClick={onNextIssue}
                aria-label="下一处问题" aria-keyshortcuts="Alt+ArrowDown"
                title="下一处 (Alt+↓)"
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      ) : (
        onAdminFilterChange && <div className="flex items-center gap-1.5">
          {[
            {
              key: 'all' as const,
              label: '全部',
              count: null,
              active: 'bg-slate-800 text-white border-slate-800',
              idle: 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100',
            },
            {
              key: 'edited' as const,
              label: '人工修正',
              count: editedCount,
              active: 'bg-violet-600 text-white border-violet-600',
              idle: 'bg-violet-50 text-violet-700 border-violet-200 hover:bg-violet-100',
            },
            {
              key: 'issues' as const,
              label: '异常提醒',
              count: adminIssueCount,
              active: 'bg-amber-600 text-white border-amber-600',
              idle: 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100',
            },
          ].map((pill) => {
            const isActive = adminFilter === pill.key
            const isZero = pill.count === 0
            return (
              <button
                key={pill.key}
                type="button"
                aria-pressed={isActive}
                onClick={() => onAdminFilterChange?.(pill.key)}
                className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-0.5 text-xs font-medium transition-colors cursor-pointer tabular-nums ${
                  isActive
                    ? pill.active
                    : isZero
                      ? 'border-slate-200 bg-white text-slate-400 hover:text-slate-600'
                      : pill.idle
                }`}
              >
                <span>{pill.label}</span>
                {pill.count !== null && <span>({formatNumber(pill.count)})</span>}
              </button>
            )
          })}
        </div>
      )}
      {readOnly && <span tabIndex={0} title={verificationHint} aria-description={verificationHint} className="cursor-help text-xs text-slate-500">核验细目</span>}
      {priceNoticeSlot}
    </div>
  )
}
