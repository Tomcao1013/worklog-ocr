import { AlertCircle, AlertTriangle, CheckCheck } from 'lucide-react'

export type ViewScope = 'current' | 'all'
export type ReviewFilter = 'all' | 'edited' | 'low_confidence' | 'other_warning'

interface ValidationBarProps {
  mode: 'edit' | 'readonly'
  imageCount: number
  scope: ViewScope
  onScopeChange: (scope: ViewScope) => void
  currentImageRecordCount: number
  totalRecordCount: number
  // Finance edit mode props
  verifiedCount?: number
  visibleRecordCount?: number
  onVerifyAll?: () => void
  errorCount?: number
  warningCount?: number
  onJumpNextError?: () => void
  onJumpNextWarning?: () => void
  // Admin / readonly mode props
  reviewFilter?: ReviewFilter
  onReviewFilterChange?: (filter: ReviewFilter) => void
  editedCount?: number
  lowConfidenceCount?: number
  otherWarningCount?: number
}

export function ValidationBar({
  mode,
  imageCount,
  scope,
  onScopeChange,
  currentImageRecordCount,
  totalRecordCount,
  verifiedCount = 0,
  visibleRecordCount = 0,
  onVerifyAll,
  errorCount = 0,
  warningCount = 0,
  onJumpNextError,
  onJumpNextWarning,
  reviewFilter = 'all',
  onReviewFilterChange,
  editedCount = 0,
  lowConfidenceCount = 0,
  otherWarningCount = 0,
}: ValidationBarProps) {
  const allVerified = visibleRecordCount > 0 && verifiedCount === visibleRecordCount

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/80 px-3.5 py-2">
      <div className="flex items-center gap-2">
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
      </div>

      {mode === 'edit' ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs text-slate-600">
            <span className="tabular-nums">
              已核对 <strong className="font-semibold text-slate-900">{verifiedCount}</strong>/{visibleRecordCount}
            </span>
            {visibleRecordCount > 0 && (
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
            <button
              type="button"
              onClick={onJumpNextError}
              title="点击跳转到下一处错误"
              className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700 hover:bg-rose-100 cursor-pointer tabular-nums"
            >
              <AlertCircle className="h-3.5 w-3.5" />
              <span>{errorCount} 错误</span>
            </button>
          )}

          {warningCount > 0 && (
            <button
              type="button"
              onClick={onJumpNextWarning}
              title="点击跳转到下一处提醒"
              className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800 hover:bg-amber-100 cursor-pointer tabular-nums"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              <span>{warningCount} 提醒</span>
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { key: 'all' as const, label: '全部', count: null, active: 'bg-slate-800 text-white border-slate-800' },
            {
              key: 'edited' as const,
              label: '人工修正',
              count: editedCount,
              active: 'bg-violet-600 text-white border-violet-600',
              idle: 'bg-violet-50 text-violet-700 border-violet-200 hover:bg-violet-100',
            },
            {
              key: 'low_confidence' as const,
              label: '低置信度',
              count: lowConfidenceCount,
              active: 'bg-amber-600 text-white border-amber-600',
              idle: 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100',
            },
            {
              key: 'other_warning' as const,
              label: '其他提醒',
              count: otherWarningCount,
              active: 'bg-amber-600 text-white border-amber-600',
              idle: 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100',
            },
          ].map((pill) => {
            const isActive = reviewFilter === pill.key
            const isZero = pill.count === 0
            return (
              <button
                key={pill.key}
                type="button"
                onClick={() => onReviewFilterChange?.(pill.key)}
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors cursor-pointer tabular-nums ${
                  isActive
                    ? pill.active
                    : isZero
                      ? 'border-slate-200 bg-white text-slate-400 hover:text-slate-600'
                      : pill.idle || 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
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
