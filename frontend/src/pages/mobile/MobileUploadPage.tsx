import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useLocation } from 'react-router-dom'
import { Camera, CheckCircle2, Images } from 'lucide-react'
import { ApiError, translateError } from '../../api/client'
import { financeApi } from '../../api/endpoints'
import type { MobileUploadInfo } from '../../api/types'
import { Button } from '../../components/ui/Button'

export function mobileUploadToken(hash: string) {
  if (!hash.startsWith('#') || hash.startsWith('#?')) return ''
  const values = new URLSearchParams(hash.slice(1)).getAll('token')
  return values.length === 1 && /^[A-Za-z0-9._-]+$/.test(values[0]) ? values[0] : ''
}

export function isMobileUploadExpired(expiresAt: string, now = Date.now()) {
  return !(Date.parse(expiresAt) > now)
}

export function MobileUploadPage() {
  const token = mobileUploadToken(useLocation().hash)
  return <UploadSession key={token} token={token} />
}

type UploadItem =
  | { status: 'queued' | 'uploading'; file: File }
  | { status: 'failed'; file: File; reason: string }
  | { status: 'uploaded'; name: string }

function invalidLink(err: unknown) {
  return err instanceof ApiError && [401, 403, 404, 410].includes(err.status)
}

function UploadSession({ token }: { token: string }) {
  const [info, setInfo] = useState<MobileUploadInfo>()
  const [invalid, setInvalid] = useState(!token)
  const [error, setError] = useState('')
  const [items, setItems] = useState<UploadItem[]>([])
  const running = useRef(false)
  const active = useRef(false)

  useEffect(() => {
    if (!token) return
    let cancelled = false
    active.current = true
    financeApi.getMobileUploadInfo(token).then(data => {
      if (!cancelled) setInfo(data)
    }).catch(err => {
      if (cancelled) return
      if (invalidLink(err)) setInvalid(true)
      else setError(translateError(err))
    })
    return () => { cancelled = true; active.current = false }
  }, [token])

  const expires = info?.expires_at
  useEffect(() => {
    if (!expires) return
    const timer = window.setTimeout(() => setInvalid(true), Date.parse(expires) - Date.now())
    return () => window.clearTimeout(timer)
  }, [expires])

  const expired = invalid || (!!info && isMobileUploadExpired(info.expires_at))
  const busy = items.some(item => item.status === 'uploading')
  const succeeded = items.filter(item => item.status === 'uploaded').length
  const failed = items.filter(item => item.status === 'failed').length

  async function upload(queue: UploadItem[]) {
    if (!info || expired || running.current) return
    running.current = true
    try {
      for (const [index, item] of queue.entries()) {
        if (!active.current) return
        if (item.status !== 'queued') continue
        if (isMobileUploadExpired(info.expires_at)) {
          setInvalid(true)
          break
        }
        const { file } = item
        if (file.size > info.max_image_bytes || !file.size) {
          const reason = file.size ? `单张图片超过 ${info.max_image_bytes / 1024 / 1024} MB，请压缩后重新选择` : '文件为空，请重新选择'
          queue[index] = { status: 'failed', file, reason }
          continue
        }
        queue[index] = { status: 'uploading', file }
        setItems([...queue])
        try {
          const result = await financeApi.uploadMobileImages(token, [file])
          queue[index] = { status: 'uploaded', name: result.images[0]?.original_filename || file.name }
          setInfo({ ...info, submission_id: result.submission_id, submission_no: result.submission_no, uploaded_count: result.uploaded_count })
        } catch (err) {
          if (invalidLink(err)) {
            queue[index] = { status: 'failed', file, reason: '上传链接已过期或无效' }
            setInvalid(true)
            break
          }
          const uncertain = err instanceof ApiError && [0, 408, 504].includes(err.status)
          const reason = uncertain ? '网络中断或超时，未收到回执。请先在电脑草稿确认未收到这张图，再重试。' : translateError(err)
          queue[index] = { status: 'failed', file, reason }
        }
      }
      setItems(queue.map(item => item.status === 'queued'
        ? { status: 'failed', file: item.file, reason: '链接已失效，未上传' } : item))
    } finally {
      running.current = false
    }
  }

  function select(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length) void upload([...items, ...files.map(file => ({ status: 'queued' as const, file }))])
  }

  function retry(target?: number) {
    void upload(items.map((item, index) => item.status === 'failed' && (target === undefined || target === index)
      ? { status: 'queued', file: item.file } : item))
  }

  const input = { type: 'file', accept: 'image/*,.heic,.heif', onChange: select, disabled: busy,
    className: 'absolute inset-0 h-full w-full cursor-pointer opacity-0' }
  const button = 'relative flex min-h-16 items-center justify-center gap-3 rounded-xl text-lg font-semibold transition-colors duration-150 focus-within:ring-4 focus-within:ring-blue-300'
  return (
    <main className="mx-auto max-w-md space-y-5 px-4 py-5 text-sm text-slate-900">
      <h1 className="text-[22px] font-bold">工单拍照上传</h1>
      {expired && <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-4 leading-6 text-amber-900">
        上传链接已过期或无效。请回到电脑端『核对工作台』重新点击『手机扫码传图』生成新二维码后再扫描；已成功上传的图片已保存在电脑草稿中。
      </p>}
      {info && <section className="wl-panel space-y-2 tabular-nums">
        <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
          <h2 className="text-base">{info.uploaded_count ? '上传回执' : '工单信息'}</h2>
          <span className={info.uploaded_count ? 'text-emerald-700' : 'text-slate-600'}>累计已传 {info.uploaded_count} 张</span>
        </div>
        <p>记账日期：{info.work_date}</p>
        {info.submission_no && <p className="wrap-anywhere">关联单号：{info.submission_no}</p>}
        {!expired && <p className="text-slate-600">有效期至 {new Date(info.expires_at).toLocaleString('zh-CN')}</p>}
      </section>}
      {!expired && (info ? <section className="space-y-3 text-center">
        <p className="text-balance font-medium">一次拍一张 · 四角留白 · 日期清晰 · 避开反光</p>
        <div className={busy ? 'space-y-3 opacity-60' : 'space-y-3'}>
          <label className={`${button} bg-wl-primary text-white active:bg-wl-strong`}>
            <Camera aria-hidden />拍照上传<input {...input} capture="environment" />
          </label>
          <label className={`${button} border border-wl-primary bg-white text-wl-strong active:bg-wl-soft`}>
            <Images aria-hidden />从相册多选<input {...input} multiple />
          </label>
        </div>
        <p className="text-balance text-[13px] leading-5 text-slate-600">JPG / PNG / WEBP / HEIC / HEIF · 单张最多 15 MB · 可多选</p>
      </section> : error ? <div role="alert" className="space-y-3 text-wl-danger">
        <p>{error}</p>
        <Button size="md" variant="outline" className="min-h-12" onClick={() => window.location.reload()}>重试</Button>
      </div> : <div role="status" className="space-y-3 motion-safe:animate-pulse">
        <p className="wl-panel min-h-28">正在确认上传链接…</p>
        <div className="h-16 rounded-xl bg-slate-200" /><div className="h-16 rounded-xl bg-slate-200" />
      </div>)}
      {items.length > 0 && <section className="wl-panel space-y-3">
        <h2 className="text-base font-semibold" role="status">
          {busy && (expired ? '正在确认最后一张上传结果…' : '正在上传，请勿关闭页面。')}
          已成功 {succeeded} 张，{failed} 张失败
        </h2>
        {succeeded > 0 && <p className="leading-6 text-emerald-800">已完成上传的图片已在电脑端自动开始识别，可在电脑上先核对</p>}
        {failed > 0 && !expired && <Button variant="outline" size="md" className="min-h-12 w-full text-wl-strong"
          disabled={busy} onClick={() => retry()}>重试失败项（{failed} 张）</Button>}
        <ul className="divide-y divide-wl-border border-t border-wl-border">
          {items.map((item, index) => <li key={index} className="flex items-center gap-3 py-3 last:pb-0">
            <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
              <p className="font-medium">{item.status === 'uploaded' ? item.name : item.file.name}</p>
              {item.status === 'uploaded' && <p className="flex items-center gap-1 text-emerald-700"><CheckCircle2 className="size-4 shrink-0" aria-hidden />已上传，已交由系统识别</p>}
              {item.status === 'failed' && <p className="text-wl-danger">上传失败：{item.reason}</p>}
              {item.status === 'uploading' && <p className="text-wl-strong">正在上传…</p>}
              {item.status === 'queued' && <p className="text-slate-600">{expired ? '链接已失效，未上传' : '等待上传'}</p>}
            </div>
            {item.status === 'failed' && !expired && <Button variant="outline" size="md" className="min-h-12 shrink-0"
              aria-label={`重试 ${item.file.name}`} disabled={busy} onClick={() => retry(index)}>重试</Button>}
          </li>)}
        </ul>
      </section>}
    </main>
  )
}
