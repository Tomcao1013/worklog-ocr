import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Download,
  ImageOff,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCw,
  Sparkles,
  X,
} from 'lucide-react'
import { filesApi } from '../../api/endpoints'
import type { SubmissionImage, WorkRecord } from '../../api/types'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'

export interface ImageViewerProps {
  images: SubmissionImage[]
  activeImageId: number | null
  onSelectImage: (imageId: number) => void
  records?: WorkRecord[]
  editable: boolean
  onAddFiles?: (files: File[]) => void
  onDeleteImage?: (imageId: number) => Promise<void> | void
  onReprocessImage?: (imageId: number) => Promise<void> | void
  reprocessingImageId?: number | null
}

function imageCacheSignature(img: SubmissionImage): string {
  return `${img.id}:${img.ocr_status}:${img.preprocess_meta?.applied_extra_rotate_cw ?? 0}:${img.prompt_version ?? ''}`
}

function useAuthenticatedImages(images: SubmissionImage[]) {
  const [urlMap, setUrlMap] = useState<Record<number, string>>({})
  const [errorMap, setErrorMap] = useState<Record<number, boolean>>({})
  const [retryToken, setRetryToken] = useState<Record<number, number>>({})
  const cacheRef = useRef<Map<number, { url: string; sig: string }>>(new Map())

  useEffect(() => {
    const activeIds = new Set(images.map((i) => i.id))
    // Revoke removed images
    for (const [id, entry] of cacheRef.current.entries()) {
      if (!activeIds.has(id)) {
        URL.revokeObjectURL(entry.url)
        cacheRef.current.delete(id)
        setUrlMap((prev) => {
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
    }

    const controllers: AbortController[] = []
    images.forEach((img) => {
      if (img.local_preview_url) return
      if (img.id < 0) return // optimistic placeholder

      const sig = `${imageCacheSignature(img)}#${retryToken[img.id] ?? 0}`
      const cached = cacheRef.current.get(img.id)
      if (cached && cached.sig === sig) return

      const ctrl = new AbortController()
      controllers.push(ctrl)
      setErrorMap((prev) => ({ ...prev, [img.id]: false }))
      filesApi
        .fetchImageBlobUrl(img.id, 'proc', ctrl.signal)
        .then((blobUrl) => {
          const prevEntry = cacheRef.current.get(img.id)
          if (prevEntry && prevEntry.url !== blobUrl) {
            URL.revokeObjectURL(prevEntry.url)
          }
          cacheRef.current.set(img.id, { url: blobUrl, sig })
          setUrlMap((prev) => ({ ...prev, [img.id]: blobUrl }))
        })
        .catch((err) => {
          if (err?.name === 'AbortError') return
          setErrorMap((prev) => ({ ...prev, [img.id]: true }))
        })
    })

    return () => {
      controllers.forEach((c) => c.abort())
    }
  }, [images, retryToken])

  useEffect(() => {
    const cache = cacheRef.current
    return () => {
      for (const entry of cache.values()) {
        URL.revokeObjectURL(entry.url)
      }
      cache.clear()
    }
  }, [])

  const retry = useCallback((imageId: number) => {
    const existing = cacheRef.current.get(imageId)
    if (existing) {
      URL.revokeObjectURL(existing.url)
      cacheRef.current.delete(imageId)
    }
    setUrlMap((prev) => {
      const next = { ...prev }
      delete next[imageId]
      return next
    })
    setErrorMap((prev) => ({ ...prev, [imageId]: false }))
    setRetryToken((prev) => ({ ...prev, [imageId]: (prev[imageId] || 0) + 1 }))
  }, [])

  return { urlMap, errorMap, retry }
}

export function ImageViewer({
  images,
  activeImageId,
  onSelectImage,
  records = [],
  editable,
  onAddFiles,
  onDeleteImage,
  onReprocessImage,
  reprocessingImageId = null,
}: ImageViewerProps) {
  const { urlMap, errorMap, retry } = useAuthenticatedImages(images)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)

  const [scale, setScale] = useState(1)
  const [fitMode, setFitMode] = useState(true)
  const [rotation, setRotation] = useState(0)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const panStartRef = useRef({ x: 0, y: 0, ox: 0, oy: 0 })

  const [deleteTarget, setDeleteTarget] = useState<SubmissionImage | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [downloadingOrig, setDownloadingOrig] = useState(false)

  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null
  const activeSrc = activeImage ? activeImage.local_preview_url || urlMap[activeImage.id] : undefined
  const activeError = activeImage ? Boolean(errorMap[activeImage.id]) && !activeImage.local_preview_url : false
  const isActiveProcessing = Boolean(
    activeImage &&
      (activeImage.ocr_status === 'pending' ||
        activeImage.ocr_status === 'processing' ||
        reprocessingImageId === activeImage.id),
  )

  // Reset transform on image switch
  useEffect(() => {
    setFitMode(true)
    setScale(1)
    setRotation(0)
    setOffset({ x: 0, y: 0 })
  }, [activeImage?.id])

  const zoomBy = useCallback((delta: number) => {
    setFitMode(false)
    setScale((prev) => Math.min(4, Math.max(0.25, Number((prev + delta).toFixed(2)))))
  }, [])

  const handleWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault()
    const delta = e.deltaY < 0 ? 0.15 : -0.15
    setFitMode(false)
    setScale((prev) => Math.min(4, Math.max(0.25, Number((prev + delta).toFixed(2)))))
  }, [])

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || !activeSrc) return
    e.preventDefault()
    setPanning(true)
    panStartRef.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y }
  }

  useEffect(() => {
    if (!panning) return
    const handleMove = (e: PointerEvent) => {
      setOffset({
        x: panStartRef.current.ox + (e.clientX - panStartRef.current.x),
        y: panStartRef.current.oy + (e.clientY - panStartRef.current.y),
      })
    }
    const handleUp = () => setPanning(false)
    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
    return () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
    }
  }, [panning])

  const handleDownloadOriginal = async () => {
    if (!activeImage || activeImage.id < 0 || downloadingOrig) return
    setDownloadingOrig(true)
    try {
      const blobUrl = await filesApi.fetchImageBlobUrl(activeImage.id, 'orig')
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = activeImage.original_filename || `sheet_${activeImage.id}`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
    } catch (err) {
      console.error('Failed to download original image', err)
    } finally {
      setDownloadingOrig(false)
    }
  }

  const getThumbStatusDot = (img: SubmissionImage) => {
    const busy =
      img.ocr_status === 'pending' || img.ocr_status === 'processing' || reprocessingImageId === img.id
    if (busy) {
      return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-blue-500" aria-label="识别中" />
    }
    if (img.ocr_status === 'failed' || img.triage_status === 'red') {
      return (
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full bg-rose-500 ring-1 ring-white"
          title={img.ocr_status === 'failed' ? '识别失败' : '存在阻断错误'}
        />
      )
    }
    if (img.triage_status === 'green') {
      return (
        <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500 ring-1 ring-white" title="全部绿灯" />
      )
    }
    return (
      <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-amber-400 ring-1 ring-white" title="存在待确认提醒" />
    )
  }

  const deleteTargetRecordCount = deleteTarget
    ? records.filter((r) => r.image_id === deleteTarget.id).length
    : 0

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !onDeleteImage) return
    setDeleting(true)
    try {
      await onDeleteImage(deleteTarget.id)
      setDeleteTarget(null)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="flex h-full w-full flex-col bg-slate-200 select-none">
      {/* Thumbnail strip */}
      <div className="flex items-center gap-2 overflow-x-auto border-b border-slate-300/80 bg-white px-3 py-2">
        {images.map((img, idx) => {
          const isActive = activeImage?.id === img.id
          const src = img.local_preview_url || urlMap[img.id]
          const label = img.sheet_no?.trim() || img.original_filename
          const busy =
            img.ocr_status === 'pending' || img.ocr_status === 'processing' || reprocessingImageId === img.id
          return (
            <div
              key={img.id}
              onClick={() => onSelectImage(img.id)}
              title={`图 ${idx + 1}: ${label} (${img.original_filename})`}
              className={`group relative flex h-16 w-20 shrink-0 flex-col overflow-hidden rounded-lg border-2 bg-slate-100 transition-all cursor-pointer ${
                isActive ? 'border-blue-600 ring-2 ring-blue-500/20' : 'border-slate-200 hover:border-slate-400'
              }`}
            >
              <div className="relative flex-1 min-h-0 w-full overflow-hidden">
                {src ? (
                  <img src={src} alt={label} className="h-full w-full object-cover" draggable={false} />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-slate-400">
                    {errorMap[img.id] ? <ImageOff className="h-4 w-4" /> : <Loader2 className="h-4 w-4 animate-spin" />}
                  </div>
                )}

                <span className="absolute top-0.5 left-0.5 rounded bg-slate-900/60 px-1 text-[9px] font-medium text-white tabular-nums">
                  {idx + 1}
                </span>

                {editable && img.id > 0 && !busy && onDeleteImage && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      setDeleteTarget(img)
                    }}
                    title="删除原图"
                    className="absolute top-0.5 right-0.5 hidden h-4 w-4 items-center justify-center rounded-full bg-slate-900/75 text-white hover:bg-rose-600 group-hover:flex cursor-pointer"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>

              <div className="flex h-5 shrink-0 items-center gap-1 border-t border-slate-200/80 bg-white px-1">
                {getThumbStatusDot(img)}
                <span className="min-w-0 flex-1 truncate text-[10px] font-medium text-slate-700 tabular-nums">
                  {label}
                </span>
              </div>
            </div>
          )
        })}

        {editable && onAddFiles && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              multiple
              className="hidden"
              onChange={(e) => {
                const list = Array.from(e.target.files || [])
                if (list.length > 0) onAddFiles(list)
                e.target.value = ''
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex h-16 w-16 shrink-0 flex-col items-center justify-center gap-0.5 rounded-lg border border-dashed border-slate-300 bg-slate-50 text-[11px] font-medium text-slate-500 transition-colors hover:border-blue-500 hover:bg-blue-50 hover:text-blue-600 cursor-pointer"
            >
              <Plus className="h-4 w-4" />
              <span>添加</span>
            </button>
          </>
        )}
      </div>

      {/* Main canvas */}
      <div
        ref={canvasRef}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        className={`relative flex flex-1 min-h-0 items-center justify-center overflow-hidden bg-slate-200 ${
          panning ? 'cursor-grabbing' : activeSrc ? 'cursor-grab' : 'cursor-default'
        }`}
      >
        {!activeImage ? (
          <div className="flex flex-col items-center gap-2 text-slate-500">
            <ImageOff className="h-8 w-8" />
            <p className="text-sm">暂无单据原图</p>
          </div>
        ) : activeError ? (
          <div className="flex flex-col items-center gap-2.5 rounded-xl bg-white/90 px-6 py-5 text-slate-600 shadow-sm">
            <AlertCircle className="h-6 w-6 text-rose-500" />
            <p className="text-sm font-medium">工作图加载失败</p>
            <Button size="xs" variant="outline" onClick={() => retry(activeImage.id)}>
              <RefreshCw className="h-3.5 w-3.5" />
              重新加载
            </Button>
          </div>
        ) : !activeSrc ? (
          <div className="flex items-center gap-2 text-sm text-slate-600">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>正在加载工作图...</span>
          </div>
        ) : (
          <div
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale}) rotate(${rotation}deg)`,
              transition: panning ? 'none' : 'transform 120ms ease-out',
            }}
            className="flex items-center justify-center p-6"
          >
            <img
              src={activeSrc}
              alt={activeImage.sheet_no || activeImage.original_filename}
              draggable={false}
              className={`rounded-xs bg-white shadow-md ${
                fitMode ? 'max-h-[calc(100vh-220px)] max-w-full object-contain' : 'max-w-none'
              }`}
            />
          </div>
        )}

        {/* Active filename pill top-left */}
        {activeImage && (
          <div className="pointer-events-none absolute top-2.5 left-3 flex max-w-[72%] items-center gap-1.5 rounded-md bg-slate-900/60 px-2 py-0.5 text-[11px] text-white backdrop-blur-xs">
            {activeImage.sheet_no && (
              <span className="font-semibold tabular-nums">No.{activeImage.sheet_no}</span>
            )}
            <span className="truncate opacity-85">{activeImage.original_filename}</span>
          </div>
        )}

        {/* Floating bottom-center toolbar */}
        {activeImage && activeSrc && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-slate-200 bg-white/95 px-2 py-1 text-slate-700 shadow-sm backdrop-blur-sm"
          >
            <button
              type="button"
              onClick={() => zoomBy(-0.2)}
              title="缩小"
              className="rounded-full p-1.5 hover:bg-slate-100 cursor-pointer"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <span className="min-w-11 text-center text-xs font-medium tabular-nums">
              {Math.round(scale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => zoomBy(0.2)}
              title="放大"
              className="rounded-full p-1.5 hover:bg-slate-100 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            <div className="mx-1 h-3.5 w-px bg-slate-200" />
            <button
              type="button"
              onClick={() => setRotation((r) => (r + 90) % 360)}
              title="顺时针旋转 90°"
              className="rounded-full p-1.5 hover:bg-slate-100 cursor-pointer"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setFitMode(true)
                setScale(1)
                setOffset({ x: 0, y: 0 })
              }}
              title="适应窗口"
              className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium hover:bg-slate-100 cursor-pointer ${
                fitMode ? 'text-blue-600' : ''
              }`}
            >
              <Maximize2 className="h-3 w-3" />
              <span>适应</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setFitMode(false)
                setScale(1)
                setOffset({ x: 0, y: 0 })
              }}
              title="原始尺寸 1:1"
              className={`rounded-full px-2 py-1 text-xs font-medium hover:bg-slate-100 cursor-pointer tabular-nums ${
                !fitMode && scale === 1 ? 'text-blue-600' : ''
              }`}
            >
              1:1
            </button>

            {activeImage.id > 0 && (
              <>
                <div className="mx-1 h-3.5 w-px bg-slate-200" />
                {editable && onReprocessImage && (
                  <button
                    type="button"
                    disabled={isActiveProcessing}
                    onClick={() => onReprocessImage(activeImage.id)}
                    title="使用最新规则与主数据重新识别此单"
                    className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:text-slate-400 cursor-pointer whitespace-nowrap"
                  >
                    {isActiveProcessing ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    <span>重新识别</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={downloadingOrig}
                  onClick={handleDownloadOriginal}
                  title="下载原始未压缩上传图"
                  className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-400 cursor-pointer whitespace-nowrap"
                >
                  {downloadingOrig ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Download className="h-3 w-3" />
                  )}
                  <span>下载原图</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Delete confirmation modal */}
      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => !deleting && setDeleteTarget(null)}
        title="确认删除原图"
        footer={
          <>
            <Button variant="outline" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              取消
            </Button>
            <Button variant="danger" onClick={handleConfirmDelete} loading={deleting}>
              确认删除
            </Button>
          </>
        }
      >
        <p className="leading-relaxed">
          删除该原图将同时移除其关联的{' '}
          <strong className="font-semibold text-slate-900 tabular-nums">{deleteTargetRecordCount}</strong>{' '}
          条明细记录，确定删除吗？
        </p>
      </Modal>
    </div>
  )
}
