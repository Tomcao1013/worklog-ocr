import { ChevronDown, ChevronUp } from 'lucide-react'

interface SortableThProps {
  label: string
  sortKey: string
  activeSort: string
  order: 'asc' | 'desc'
  onSort: (key: string) => void
  align?: 'left' | 'right'
}

export function SortableTh({ label, sortKey, activeSort, order, onSort, align = 'left' }: SortableThProps) {
  const active = sortKey === activeSort
  const Chevron = order === 'asc' ? ChevronUp : ChevronDown
  return (
    <th scope="col" aria-sort={active ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`flex w-full cursor-pointer items-center gap-1 px-4 py-3 whitespace-nowrap hover:text-blue-700 ${
          align === 'right' ? 'justify-end' : 'justify-start'
        } ${active ? 'text-blue-700' : ''}`}
      >
        {label}
        {active && <Chevron className="h-3 w-3" aria-hidden="true" />}
      </button>
    </th>
  )
}
