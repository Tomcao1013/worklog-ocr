import { ChevronDown, ChevronUp } from 'lucide-react'
import type { ValidationSummary } from '../../api/types'
import { formatNumber } from '../../utils/format'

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
  onVerifyAll?: () => void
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
  verifiedCount = 0,
  visibleRecordCount = 0,
  onVerifyAll,
  adminFilter = 'all',
  onAdminFilterChange,
  editedCount = 0,
  adminIssueCount = 0,
}: ValidationBarProps) {
  const allVerified = visibleRecordCount > 0 && verifiedCount === visibleRecordCount
  const errorCount = validation.error_count
  const unresolvedWarningCount = validation.unresolved_warning_count
  const warningCount = validation.warning_count

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/80 px-3.5 py-2">
      {/* Left: scope switch & issue filter */}
      <div className="flex flex-wrap items-center gap-2">
        {imageCount >= 2 ? (
          <div className="inline-flex rounded-md border border-slate-200 bg-white p-0.5 text-xs">
            <button
              type="button"
              onClick={() => onScopeChange('current')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer tabular-nums ${
                scope === 'current' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              当前图 ({formatNumber(currentImageRecordCount)})
            </button>
            <button
              type="button"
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

        {onToggleOnlyIssues && (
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
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs text-slate-600">
            <span className="tabular-nums">
              已核对 <strong className="font-semibold text-slate-900">{formatNumber(verifiedCount)}</strong>/{formatNumber(visibleRecordCount)}
            </span>
            {visibleRecordCount > 0 && onVerifyAll && (
              <button
                type="button"
                onClick={onVerifyAll}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <span>{allVerified ? '取消全部已核对' : '全部标为已核对'}</span>
              </button>
            )}
          </div>

          {errorCount > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700 tabular-nums"
            >
              <span>{formatNumber(errorCount)} 错误</span>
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
                aria-label="上一处"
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
                aria-label="下一处"
                title="下一处 (Alt+↓)"
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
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
    </div>
  )
}
