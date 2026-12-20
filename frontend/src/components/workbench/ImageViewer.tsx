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
  X,
} from 'lucide-react'
import { filesApi } from '../../api/endpoints'
import type { SubmissionImage, WorkRecord } from '../../api/types'
import { formatNumber, formatPercent } from '../../utils/format'
import { isDialogOpen, isEditableKeyboardTarget } from '../../utils/keyboard'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'

export interface ImageViewerProps {
  images: SubmissionImage[]
  activeImageId: number | null
  flashSeq?: number
  onSelectImage: (imageId: number) => void
  records?: WorkRecord[]
  editable: boolean
  disabled?: boolean
  onAddFiles?: (files: File[]) => void
  onDeleteImage?: (imageId: number) => Promise<void> | void
  onReprocessImage?: (imageId: number) => Promise<void> | void
  reprocessingImageId?: number | null
}

function imageCacheSignature(img: SubmissionImage): string {
  return `${img.id}:${img.ocr_status}:${img.preprocess_meta?.applied_extra_rotate_cw ?? 0}:${img.prompt_version ?? ''}`
}

function clampScale(value: number): number {
  return Math.min(4, Math.max(0.25, Number(value.toFixed(2))))
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError'
}

function useAuthenticatedImages(images: SubmissionImage[], activeImageId: number | null) {
  const [thumbMap, setThumbMap] = useState<Record<number, string>>({})
  const [thumbErrorMap, setThumbErrorMap] = useState<Record<number, boolean>>({})
  const [procMap, setProcMap] = useState<Record<number, string>>({})
  const [procErrorMap, setProcErrorMap] = useState<Record<number, boolean>>({})
  const [retryToken, setRetryToken] = useState<Record<number, number>>({})
  const thumbCacheRef = useRef<Map<number, { url: string; sig: string }>>(new Map())
  const procCacheRef = useRef<Map<number, { url: string; sig: string }>>(new Map())

  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null
  const activeId = activeImage?.id ?? null

  // Thumbnail strip: load 'thumb' with fallback to 'proc'
  useEffect(() => {
    const activeIds = new Set(images.map((i) => i.id))
    for (const [id, entry] of thumbCacheRef.current.entries()) {
      if (!activeIds.has(id)) {
        URL.revokeObjectURL(entry.url)
        thumbCacheRef.current.delete(id)
        setThumbMap((prev) => {
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
    }
    for (const [id, entry] of procCacheRef.current.entries()) {
      if (!activeIds.has(id)) {
        URL.revokeObjectURL(entry.url)
        procCacheRef.current.delete(id)
        setProcMap((prev) => {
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
      const cached = thumbCacheRef.current.get(img.id)
      if (cached && cached.sig === sig) return

      const ctrl = new AbortController()
      controllers.push(ctrl)
      setThumbErrorMap((prev) => ({ ...prev, [img.id]: false }))
      filesApi
        .fetchImageBlobUrl(img.id, 'thumb', ctrl.signal)
        .catch((err) => {
          if (isAbortError(err)) throw err
          return filesApi.fetchImageBlobUrl(img.id, 'proc', ctrl.signal)
        })
        .then((blobUrl) => {
          if (ctrl.signal.aborted) {
            URL.revokeObjectURL(blobUrl)
            return
          }
          const prevEntry = thumbCacheRef.current.get(img.id)
          if (prevEntry && prevEntry.url !== blobUrl) {
            URL.revokeObjectURL(prevEntry.url)
          }
          thumbCacheRef.current.set(img.id, { url: blobUrl, sig })
          setThumbMap((prev) => ({ ...prev, [img.id]: blobUrl }))
        })
        .catch((err) => {
          if (isAbortError(err)) return
          setThumbErrorMap((prev) => ({ ...prev, [img.id]: true }))
        })
    })

    return () => {
      controllers.forEach((c) => c.abort())
    }
  }, [images, retryToken])

  // Main preview: load 'proc' for active image (cached across switches)
  useEffect(() => {
    if (!activeImage || activeImage.local_preview_url || activeImage.id < 0) return

    const sig = `${imageCacheSignature(activeImage)}#${retryToken[activeImage.id] ?? 0}`
    const cached = procCacheRef.current.get(activeImage.id)
    if (cached && cached.sig === sig) return

    const ctrl = new AbortController()
    setProcErrorMap((prev) => ({ ...prev, [activeImage.id]: false }))
    filesApi
      .fetchImageBlobUrl(activeImage.id, 'proc', ctrl.signal)
      .then((blobUrl) => {
        if (ctrl.signal.aborted) {
          URL.revokeObjectURL(blobUrl)
          return
        }
        const prevEntry = procCacheRef.current.get(activeImage.id)
        if (prevEntry && prevEntry.url !== blobUrl) {
          URL.revokeObjectURL(prevEntry.url)
        }
        procCacheRef.current.set(activeImage.id, { url: blobUrl, sig })
        setProcMap((prev) => ({ ...prev, [activeImage.id]: blobUrl }))
      })
      .catch((err) => {
        if (isAbortError(err)) return
        setProcErrorMap((prev) => ({ ...prev, [activeImage.id]: true }))
      })

    return () => {
      ctrl.abort()
    }
  }, [activeImage, activeId, retryToken])

  useEffect(() => {
    const thumbCache = thumbCacheRef.current
    const procCache = procCacheRef.current
    return () => {
      for (const entry of thumbCache.values()) {
        URL.revokeObjectURL(entry.url)
      }
      thumbCache.clear()
      for (const entry of procCache.values()) {
        URL.revokeObjectURL(entry.url)
      }
      procCache.clear()
    }
  }, [])

  const retry = useCallback((imageId: number) => {
    const existingThumb = thumbCacheRef.current.get(imageId)
    if (existingThumb) {
      URL.revokeObjectURL(existingThumb.url)
      thumbCacheRef.current.delete(imageId)
    }
    const existingProc = procCacheRef.current.get(imageId)
    if (existingProc) {
      URL.revokeObjectURL(existingProc.url)
      procCacheRef.current.delete(imageId)
    }
    setThumbMap((prev) => {
      const next = { ...prev }
      delete next[imageId]
      return next
    })
    setProcMap((prev) => {
      const next = { ...prev }
      delete next[imageId]
      return next
    })
    setThumbErrorMap((prev) => ({ ...prev, [imageId]: false }))
    setProcErrorMap((prev) => ({ ...prev, [imageId]: false }))
    setRetryToken((prev) => ({ ...prev, [imageId]: (prev[imageId] || 0) + 1 }))
  }, [])

  return { thumbMap, thumbErrorMap, procMap, procErrorMap, retry }
}

export function ImageViewer({
  images,
  activeImageId,
  flashSeq = 0,
  onSelectImage,
  records = [],
  editable,
  disabled = false,
  onAddFiles,
  onDeleteImage,
  onReprocessImage,
  reprocessingImageId = null,
}: ImageViewerProps) {
  const { thumbMap, thumbErrorMap, procMap, procErrorMap, retry } = useAuthenticatedImages(
    images,
    activeImageId,
  )
  const fileInputRef = useRef<HTMLInputElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)

  const lastFlashSeq = useRef(flashSeq)
  const [flashing, setFlashing] = useState(false)
  useEffect(() => {
    if (lastFlashSeq.current === flashSeq) return
    lastFlashSeq.current = flashSeq
    setFlashing(true)
    const timer = window.setTimeout(() => setFlashing(false), 600)
    return () => window.clearTimeout(timer)
  }, [flashSeq])

  const [scale, setScale] = useState(1)
  const [fitMode, setFitMode] = useState(true)
  const [rotation, setRotation] = useState(0)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const panStartRef = useRef({ x: 0, y: 0, ox: 0, oy: 0 })
  const transformRef = useRef({ scale: 1, offset: { x: 0, y: 0 } })
  transformRef.current = { scale, offset }

  const [deleteTarget, setDeleteTarget] = useState<SubmissionImage | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [downloadingOrig, setDownloadingOrig] = useState(false)

  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null
  const activeSrc = activeImage ? activeImage.local_preview_url || procMap[activeImage.id] : undefined
  const activeError = activeImage
    ? Boolean(procErrorMap[activeImage.id]) && !activeImage.local_preview_url
    : false
  const isActiveProcessing = Boolean(
    activeImage &&
      (activeImage.ocr_status === 'pending' ||
        activeImage.ocr_status === 'processing' ||
        reprocessingImageId === activeImage.id),
  )

  const resetTransform = useCallback(() => {
    setFitMode(true)
    setScale(1)
    setRotation(0)
    setOffset({ x: 0, y: 0 })
  }, [])

  // Reset transform on image switch
  useEffect(() => {
    resetTransform()
  }, [activeImage?.id, resetTransform])

  const zoomBy = useCallback((delta: number) => {
    setScale((prev) => clampScale(prev + delta))
  }, [])

  // Cursor-anchored wheel zoom (non-passive native listener so preventDefault works reliably)
  useEffect(() => {
    const container = canvasRef.current
    if (!container) return

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault()
      const delta = e.deltaY < 0 ? 0.15 : -0.15
      const { scale: prevScale, offset: prevOffset } = transformRef.current
      const nextScale = clampScale(prevScale + delta)
      if (nextScale === prevScale) return

      const rect = container.getBoundingClientRect()
      const cx = e.clientX - rect.left - rect.width / 2
      const cy = e.clientY - rect.top - rect.height / 2
      const ratio = nextScale / prevScale
      const nextOffset = {
        x: cx - (cx - prevOffset.x) * ratio,
        y: cy - (cy - prevOffset.y) * ratio,
      }
      transformRef.current = { scale: nextScale, offset: nextOffset }
      setScale(nextScale)
      setOffset(nextOffset)
    }

    container.addEventListener('wheel', handleWheel, { passive: false })
    return () => container.removeEventListener('wheel', handleWheel)
  }, [])

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return
      if (isEditableKeyboardTarget(e.target) || isEditableKeyboardTarget(document.activeElement)) {
        return
      }
      if (isDialogOpen()) return

      if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        zoomBy(0.2)
      } else if (e.key === '-') {
        e.preventDefault()
        zoomBy(-0.2)
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault()
        setRotation((r) => (r + 90) % 360)
      } else if (e.key === '0') {
        e.preventDefault()
        resetTransform()
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (images.length <= 1) return
        const currentIdx = activeImage ? images.findIndex((img) => img.id === activeImage.id) : -1
        if (currentIdx < 0) return
        const nextIdx = e.key === 'ArrowLeft' ? currentIdx - 1 : currentIdx + 1
        if (nextIdx >= 0 && nextIdx < images.length) {
          e.preventDefault()
          onSelectImage(images[nextIdx].id)
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [images, activeImage, onSelectImage, zoomBy, resetTransform])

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
          title={img.ocr_status === 'failed' ? '识别失败' : '有错误'}
        />
      )
    }
    if (img.triage_status === 'green') {
      return (
        <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500 ring-1 ring-white" title="无问题" />
      )
    }
    return (
      <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-amber-400 ring-1 ring-white" title="待确认" />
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
    <div className="@container flex h-full w-full flex-col bg-slate-200 select-none">
      {/* Thumbnail strip */}
      <div className="flex items-center gap-2 overflow-x-auto border-b border-slate-300/80 bg-white px-3 py-2">
        {images.map((img, idx) => {
          const isActive = activeImage?.id === img.id
          const src = img.local_preview_url || thumbMap[img.id] || procMap[img.id]
          const sheetNo = img.sheet_no?.trim()
          const label = sheetNo || `图 ${idx + 1}`
          const busy =
            img.ocr_status === 'pending' || img.ocr_status === 'processing' || reprocessingImageId === img.id
          return (
            <div key={img.id} className="group relative shrink-0">
              <button
                type="button"
                onClick={() => onSelectImage(img.id)}
                title={sheetNo ? `图 ${idx + 1} · No.${sheetNo}` : label}
                aria-pressed={isActive}
                className={`flex h-16 w-20 flex-col overflow-hidden rounded-md border-2 bg-slate-100 text-left transition-colors cursor-pointer ${
                  isActive ? 'border-blue-600 ring-2 ring-blue-500/20' : 'border-slate-200 hover:border-slate-400'
                }`}
              >
                <span className="relative flex-1 min-h-0 w-full overflow-hidden">
                  {src ? (
                    <img src={src} alt="" className="h-full w-full object-cover" draggable={false} />
                  ) : (
                    <span className="flex h-full w-full items-center justify-center text-slate-400">
                      {thumbErrorMap[img.id] ? (
                        <ImageOff className="h-4 w-4" />
                      ) : (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      )}
                    </span>
                  )}
                  <span className="absolute top-0.5 left-0.5 rounded-md bg-slate-900/60 px-1 text-[11px] font-medium text-white tabular-nums">
                    {idx + 1}
                  </span>
                </span>
                <span className="flex h-5 w-full shrink-0 items-center gap-1 border-t border-slate-200/80 bg-white px-1">
                  {getThumbStatusDot(img)}
                  <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-slate-700 font-mono tabular-nums">
                    {label}
                  </span>
                </span>
              </button>
              {editable && img.id > 0 && !busy && onDeleteImage && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setDeleteTarget(img)}
                  title="删除原图"
                  className="absolute top-1 right-1 hidden h-4 w-4 items-center justify-center rounded-full bg-slate-900/75 text-white hover:bg-rose-600 disabled:cursor-not-allowed disabled:opacity-40 group-hover:flex group-focus-within:flex cursor-pointer"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              )}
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
              disabled={disabled}
              className="hidden"
              onChange={(e) => {
                if (disabled) return
                const list = Array.from(e.target.files || [])
                if (list.length > 0) onAddFiles(list)
                e.target.value = ''
              }}
            />
            <button
              type="button"
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
              className="flex h-16 w-16 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md border border-dashed border-slate-300 bg-slate-50 text-[11px] font-medium text-slate-500 transition-colors hover:border-blue-500 hover:bg-blue-50 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-slate-300 disabled:hover:bg-slate-50 disabled:hover:text-slate-500 cursor-pointer"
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
        onPointerDown={handlePointerDown}
        className={`relative flex flex-1 min-h-0 items-center justify-center overflow-hidden bg-slate-200 ${
          flashing ? 'ring-inset ring-2 ring-blue-400' : ''
        } ${panning ? 'cursor-grabbing' : activeSrc ? 'cursor-grab' : 'cursor-default'}`}
      >
        {!activeImage ? (
          <div className="flex flex-col items-center gap-2 text-slate-500">
            <ImageOff className="h-8 w-8" />
            <p className="text-sm">暂无单据原图</p>
          </div>
        ) : activeError ? (
          <div className="flex flex-col items-center gap-2.5 rounded-lg border border-slate-200 bg-white/90 px-6 py-5 text-slate-600">
            <AlertCircle className="h-6 w-6 text-rose-500" />
            <p className="text-sm font-medium">原图加载失败</p>
            <Button size="xs" variant="outline" onClick={() => retry(activeImage.id)}>
              <RefreshCw className="h-3.5 w-3.5" />
              重新加载
            </Button>
          </div>
        ) : !activeSrc ? (
          <div className="flex items-center gap-2 text-sm text-slate-600">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中…</span>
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
              className={`rounded-md bg-white shadow-sm ${
                fitMode ? 'max-h-[calc(100vh-220px)] max-w-full object-contain' : 'max-w-none'
              }`}
            />
          </div>
        )}

        {/* Active filename pill top-left */}
        {activeImage && (
          <div className="pointer-events-none absolute top-2.5 left-3 flex max-w-[72%] items-center gap-1.5 rounded-md bg-slate-900/60 px-2 py-0.5 text-[11px] text-white backdrop-blur-xs">
            {activeImage.sheet_no && (
              <span className="pointer-events-auto truncate font-semibold font-mono tabular-nums" title={`No.${activeImage.sheet_no}`}>
                No.{activeImage.sheet_no}
              </span>
            )}
            <span className="truncate opacity-85">{activeImage.original_filename}</span>
          </div>
        )}

        {/* Floating bottom-center toolbar */}
        {activeImage && activeSrc && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute bottom-3 left-1/2 flex w-max max-w-[calc(100%-12px)] -translate-x-1/2 items-center overflow-x-auto whitespace-nowrap rounded-full border border-slate-200 bg-white/95 px-1 py-1 text-slate-700 shadow-sm backdrop-blur-sm @[460px]:gap-0.5 @[460px]:px-2 [&>*]:shrink-0"
          >
            <button
              type="button"
              onClick={() => zoomBy(-0.2)}
              title="缩小 (-)"
              className="rounded-full p-1.5 hover:bg-slate-100 cursor-pointer"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <span className="min-w-11 text-center text-xs font-medium tabular-nums">
              {formatPercent(scale, 0)}
            </span>
            <button
              type="button"
              onClick={() => zoomBy(0.2)}
              title="放大 (+)"
              className="rounded-full p-1.5 hover:bg-slate-100 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            <div className="mx-0.5 h-3.5 w-px bg-slate-200 @[460px]:mx-1" />
            <button
              type="button"
              onClick={() => setRotation((r) => (r + 90) % 360)}
              title="顺时针旋转 90° (R)"
              className="rounded-full p-1.5 hover:bg-slate-100 cursor-pointer"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={resetTransform}
              aria-label="适应窗口"
              title="适应窗口 (0)"
              className={`inline-flex items-center gap-1 rounded-md px-1 py-1 text-xs font-medium @[460px]:px-2 hover:bg-slate-100 cursor-pointer ${
                fitMode && rotation === 0 ? 'text-blue-600' : ''
              }`}
            >
              <Maximize2 className="h-3 w-3" />
              <span className="hidden @[460px]:inline">适应</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setFitMode(false)
                setScale(1)
                setOffset({ x: 0, y: 0 })
              }}
              title="原始尺寸 1:1"
              className={`rounded-md px-1 py-1 text-xs font-medium @[460px]:px-2 hover:bg-slate-100 cursor-pointer tabular-nums ${
                !fitMode && scale === 1 ? 'text-blue-600' : ''
              }`}
            >
              1:1
            </button>

            {activeImage.id > 0 && (
              <>
                <div className="mx-0.5 h-3.5 w-px bg-slate-200 @[460px]:mx-1" />
                {onReprocessImage && (
                  <button
                    type="button"
                    disabled={disabled || isActiveProcessing}
                    onClick={() => onReprocessImage(activeImage.id)}
                    title="重新识别"
                    className="inline-flex items-center gap-1 rounded-md px-1 py-1 text-xs font-medium @[460px]:px-2 text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:text-slate-400 cursor-pointer whitespace-nowrap"
                  >
                    {isActiveProcessing ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RotateCw className="h-3 w-3" />
                    )}
                    <span>重新识别</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={downloadingOrig}
                  onClick={handleDownloadOriginal}
                  aria-label="下载原图"
                  title="下载原图"
                  className="inline-flex items-center gap-1 rounded-md px-1 py-1 text-xs font-medium @[460px]:px-2 text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-400 cursor-pointer whitespace-nowrap"
                >
                  {downloadingOrig ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Download className="h-3 w-3" />
                  )}
                  <span className="hidden @[460px]:inline">下载原图</span>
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
          删除原图会同时删除{' '}
          <strong className="font-semibold text-slate-900 tabular-nums">{formatNumber(deleteTargetRecordCount)}</strong>{' '}
          条明细。
        </p>
      </Modal>
    </div>
  )
}
