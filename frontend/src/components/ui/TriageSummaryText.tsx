import type { TriageSummary } from '../../api/types'
import { formatNumber } from '../../utils/format'

export function TriageSummaryText({ summary }: { summary?: TriageSummary }) {
  const { red = 0, yellow = 0 } = summary ?? {}
  if (!red && !yellow) return null
  return (
    <div className="mt-0.5 text-[11px] tabular-nums whitespace-nowrap">
      {red > 0 && <span className="text-rose-700">{formatNumber(red)} 错误</span>}
      {red > 0 && yellow > 0 && ' · '}
      {yellow > 0 && <span className="text-amber-700">{formatNumber(yellow)} 待确认</span>}
    </div>
  )
}
