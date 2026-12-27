import { useEffect, useRef, useState, type FormEvent } from 'react'
import { translateError } from '../../api/client'
import { masterDataApi } from '../../api/endpoints'
import type { PieceRate, ProcessType } from '../../api/types'
import { formatUnitPrice } from '../../utils/format'
import { Button } from '../ui/Button'

export interface RateReference {
  product_key: string
  process_type: ProcessType
  workshop: string
  unit_price: number | null
}

export const processLabels = { main: '主加工', chemao: '车毛', chengmao: '称毛' }

type RateKey = Omit<RateReference, 'unit_price'>
type Impact = Awaited<ReturnType<typeof masterDataApi.getPieceRateImpact>>

async function findRate(key: RateKey) {
  // The list API searches remarks and partial product names too.
  for (let page = 1; ; page++) {
    const result = await masterDataApi.pieceRates.list({ q: key.product_key, process_type: key.process_type,
      workshop: key.workshop, page, page_size: 200 })
    const match = result.items.find(rate => rate.product_key === key.product_key &&
      rate.process_type === key.process_type && rate.workshop === key.workshop)
    if (match || page * result.page_size >= result.total) return match
  }
}

export function MasterDataQuickDrawer({ reference, approved, onClose, onSaved }: {
  reference: RateReference
  approved: boolean
  onClose: () => void
  onSaved: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { product_key, process_type, workshop, unit_price } = reference
  const [preview, setPreview] = useState<{ impact: Impact; rate?: PieceRate }>()
  const [price, setPrice] = useState(String(unit_price ?? ''))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  useEffect(() => {
    let cancelled = false
    const key = { product_key, process_type, workshop }
    setError('')
    Promise.all([masterDataApi.getPieceRateImpact(key), findRate(key)]).then(([impact, rate]) => {
      if (cancelled) return
      setPreview({ impact, rate })
      setPrice(String(rate?.unit_price ?? unit_price ?? ''))
    }).catch(err => { if (!cancelled) setError(translateError(err)) })
    return () => { cancelled = true }
  }, [product_key, process_type, workshop, unit_price, retry])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!preview || saving) return
    setSaving(true)
    setError('')
    const payload = { unit_price: Number(price), is_active: true }
    try {
      if (preview.rate) await masterDataApi.pieceRates.update(preview.rate.id, payload)
      else await masterDataApi.pieceRates.create({ product_key, process_type, workshop, ...payload })
    } catch (err) {
      setError(translateError(err))
      setSaving(false)
      return
    }
    onSaved()
  }

  const pending = preview?.impact.affected_pending_count ?? 0
  return (
    <dialog ref={dialog} aria-labelledby="quick-rate-title" onCancel={event => {
      event.preventDefault()
      if (!saving) onClose()
    }} className="fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-none w-[440px] max-w-full bg-white text-sm text-slate-800 shadow-xl backdrop:bg-slate-950/30 motion-safe:transition-transform motion-safe:duration-200 starting:translate-x-full">
      <form className="flex min-h-full flex-col gap-5 p-6" onSubmit={save}>
        <header className="flex items-center justify-between">
          <h2 id="quick-rate-title" className="text-lg font-semibold">补录 / 核对工价</h2>
          <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>关闭</Button>
        </header>
        <section className="space-y-2 rounded-lg bg-slate-50 p-4 wrap-anywhere">
          <p>产品：{product_key}</p>
          <p>工序：{processLabels[process_type]}</p>
          <p>车间：{workshop || '通用'}</p>
          <p>本单参考单价：{formatUnitPrice(unit_price)}</p>
        </section>
        <label>工价库标准单价（元）
          <input required type="number" min="0.0001" max="999999.9999" step="0.0001" value={price}
            disabled={!preview || saving} onChange={e => setPrice(e.target.value)}
            className="mt-2 block w-full rounded-md border border-slate-300 p-2 tabular-nums" />
        </label>
        {preview?.rate && <p>原标准价：{formatUnitPrice(preview.rate.unit_price)}{!preview.rate.is_active && '（已停用，保存将重新启用）'}</p>}
        <p className="text-xs text-slate-600">仅维护工价库，不修改财务录入的工资明细。</p>
        <footer className="mt-auto space-y-4">
          {error && <p role="alert" className="text-rose-700">{error} {!preview && <Button type="button" variant="outline" onClick={() => setRetry(n => n + 1)}>重试</Button>}</p>}
          <div role="status" className="rounded-lg bg-blue-50 p-3 text-blue-900">
            {preview ? <>预计保存后将重算{!approved && pending > 0 ? `本单及另外 ${pending - 1}` : ` ${pending}`} 张未审结单据；{preview.impact.approved_frozen_count} 张已通过单据受快照冻结保护，不受影响。</> : error ? '无法确认影响范围，暂不可保存' : '正在核对工价及影响范围…'}
          </div>
          <Button type="submit" className="w-full" disabled={!preview} loading={saving}>
            {preview?.rate ? '更新工价' : '新增工价'}
          </Button>
        </footer>
      </form>
    </dialog>
  )
}
