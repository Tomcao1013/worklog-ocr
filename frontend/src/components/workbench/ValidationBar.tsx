import {
  AlertCircle,
  AlertTriangle,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Filter,
} from 'lucide-react'
import type { ValidationSummary } from '../../api/types'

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
          <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs">
            <button
              type="button"
              onClick={() => onScopeChange('current')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer tabular-nums ${
                scope === 'current' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              当前图 ({currentImageRecordCount})
            </button>
            <button
              type="button"
              onClick={() => onScopeChange('all')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer tabular-nums ${
                scope === 'all' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              全部 ({totalRecordCount})
            </button>
          </div>
        ) : (
          <span className="text-xs font-medium text-slate-600 tabular-nums">
            明细记录 ({totalRecordCount})
          </span>
        )}

        {onToggleOnlyIssues && (
          <button
            type="button"
            onClick={onToggleOnlyIssues}
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors cursor-pointer tabular-nums ${
              onlyIssues
                ? 'border-amber-500 bg-amber-500 text-white'
                : 'border-slate-200 bg-white text-slate-600 hover:border-amber-300 hover:text-amber-800'
            }`}
          >
            <Filter className="h-3 w-3" />
            <span>仅看异常</span>
            {issueCount > 0 && <span>({issueCount})</span>}
          </button>
        )}
      </div>

      {/* Right: backend validation counts, jump controls, actions */}
      {!readOnly ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs text-slate-600">
            <span className="tabular-nums">
              已核对 <strong className="font-semibold text-slate-900">{verifiedCount}</strong>/{visibleRecordCount}
            </span>
            {visibleRecordCount > 0 && onVerifyAll && (
              <button
                type="button"
                onClick={onVerifyAll}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <CheckCheck className="h-3.5 w-3.5 text-emerald-600" />
                <span>{allVerified ? '取消全标' : '一键全标'}</span>
              </button>
            )}
          </div>

          {errorCount > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700 tabular-nums"
              title="存在阻断提交的错误"
            >
              <AlertCircle className="h-3.5 w-3.5" />
              <span>{errorCount} 错误</span>
            </span>
          )}

          {(unresolvedWarningCount > 0 || warningCount > 0) && (
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium tabular-nums ${
                unresolvedWarningCount > 0
                  ? 'border-amber-300 bg-amber-50 text-amber-800'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-700'
              }`}
              title={`待确认提醒 ${unresolvedWarningCount} / 总提醒 ${warningCount}`}
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              <span>
                {unresolvedWarningCount > 0
                  ? `${unresolvedWarningCount} 待确认`
                  : `提醒已全确认 (${warningCount})`}
              </span>
            </span>
          )}

          {issueCount > 0 && (onPrevIssue || onNextIssue) && (
            <div className="inline-flex items-center overflow-hidden rounded-md border border-slate-200 bg-white text-xs">
              <button
                type="button"
                onClick={onPrevIssue}
                title="跳转到上一处异常"
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <ChevronUp className="h-3.5 w-3.5" />
                <span>上一处</span>
              </button>
              <span className="border-x border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-500 tabular-nums">
                {activeIssueIndex >= 0 ? activeIssueIndex + 1 : 0}/{issueCount}
              </span>
              <button
                type="button"
                onClick={onNextIssue}
                title="跳转到下一处异常"
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <span>下一处</span>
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
                onClick={() => onAdminFilterChange?.(pill.key)}
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors cursor-pointer tabular-nums ${
                  isActive
                    ? pill.active
                    : isZero
                      ? 'border-slate-200 bg-white text-slate-400 hover:text-slate-600'
                      : pill.idle
                }`}
              >
                <span>{pill.label}</span>
                {pill.count !== null && <span>({pill.count})</span>}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
