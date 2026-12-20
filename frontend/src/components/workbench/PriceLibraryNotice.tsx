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
  const { recordCount, pairs } = useMemo(() => {
    let recordCount = 0
    const labels = new Map<string, string>()
    for (const flags of Object.values(recordIssues ?? {})) {
      let matched = false
      for (const flag of flags) {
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
    }
    return { recordCount, pairs: Array.from(labels.values()) }
  }, [recordIssues])

  if (recordCount === 0) return null

  return (
    <div
      className="flex shrink-0 items-center gap-2 border-b border-amber-200/80 bg-amber-50/70 px-3.5 py-1.5 text-xs text-amber-900"
      title={pairs.join('、')}
    >
      <AlertTriangle className="h-4 w-4 shrink-0" />
      <span className="truncate">
        工价库未收录 {pairs.length} 个品名/工序，涉及 {recordCount} 条记录：
        {pairs.slice(0, 5).join('、')}{pairs.length > 5 ? ' 等' : ''}
      </span>
    </div>
  )
}
