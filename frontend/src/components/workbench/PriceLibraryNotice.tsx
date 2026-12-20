import { AlertTriangle } from 'lucide-react'
import { useMemo } from 'react'
import type { FlagItem } from '../../api/types'

const PROCESS_LABELS: Record<string, string> = {
  main: '主加工',
  chemao: '车毛',
  chengmao: '称毛',
}

export default function PriceLibraryNotice({
  recordIssues,
}: {
  recordIssues: Record<string, FlagItem[]> | undefined
}) {
  const { recordCount, conflictCount, pairs } = useMemo(() => {
    let recordCount = 0
    let conflictCount = 0
    const labels = new Map<string, string>()
    for (const flags of Object.values(recordIssues ?? {})) {
      let matched = false
      let hasConflict = false
      for (const flag of flags) {
        if (flag.code === 'PRICE_CONFLICT') hasConflict = true
        if (flag.code !== 'RATE_NOT_IN_MASTER') continue
        matched = true
        const productKey = String(flag.meta?.product_key ?? '')
        const processType = String(flag.meta?.process_type ?? '')
        labels.set(
          `${productKey}|${processType}`,
          `${productKey || '未归一品名'} / ${PROCESS_LABELS[processType] ?? processType}`,
        )
      }
      if (matched) recordCount++
      if (hasConflict) conflictCount++
    }
    return { recordCount, conflictCount, pairs: Array.from(labels.values()) }
  }, [recordIssues])

  if (recordCount === 0 && conflictCount === 0) return null

  return (
    <div
      className="flex shrink-0 items-center gap-2 border-b border-amber-200/80 bg-amber-50/70 px-3.5 py-1.5 text-xs text-amber-900"
      title={recordCount > 0 ? pairs.join('、') : undefined}
    >
      <AlertTriangle className="h-4 w-4 shrink-0" />
      <span className="truncate">
        {recordCount > 0 && (
          <>
            工价库未收录 {pairs.length} 个品名/工序，涉及 {recordCount} 条记录：
            {pairs.slice(0, 5).join('、')}{pairs.length > 5 ? ' 等' : ''}
          </>
        )}
        {recordCount > 0 && conflictCount > 0 && '；'}
        {conflictCount > 0 && `${conflictCount} 条记录单价与工价库不同`}
      </span>
    </div>
  )
}
