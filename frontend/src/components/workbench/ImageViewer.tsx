import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  Lock,
  Ruler,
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
import { fetchAuthenticatedBlobUrl } from '../../api/client'
import { useToast } from '../ui/Toast'
import { filesApi } from '../../api/endpoints'
import type { BboxNorm, SubmissionImage, WorkRecord } from '../../api/types'
import { clientPointToNorm1000, computeSpotlightViewport, hitTestRecordBbox, isEvidenceCurrentForImage, isValidBboxNorm, LruBlobCache } from '../../utils/imageCacheLru'
import { formatNumber, formatPercent } from '../../utils/format'
import { isDialogOpen, isEditableKeyboardTarget } from '../../utils/keyboard'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'

export interface ImageViewerHandle {
  zoomIn(): void
  zoomOut(): void
  rotateCw(): void
  setPeekOrig(peek: boolean): void
  toggleViewportLock(): void
  toggleReadingGuide(): void
  prevImage(): void
  nextImage(): void
}

export interface ImageViewerProps {
  activeRecordId?: number | null
  activeCellColIndex?: number | null
  spotlightAutoZoomSeq?: number
  onSelectRecordByImageClick?: (recordId: number) => void
  activeRowAnchor?: {
    staffCode?: string
    staffName?: string
    quantity?: number | null
    rowLabel?: string
  } | null
  onAppendFiles?: (files: File[]) => void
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
  onReprocessWithRotate?: (normalizedRotation: number) => Promise<void> | void
  reprocessingImageId?: number | null
}

function Spotlight({ box, maskId, scale }: { box: BboxNorm; maskId: string; scale: number }) {
  const [x, y, x2, y2] = box
  const rect = { x, y, width: x2 - x, height: y2 - y }
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full"
      viewBox="0 0 1000 1000" preserveAspectRatio="none">
      <defs>
        <mask id={maskId}>
          <rect width="1000" height="1000" fill="white" />
          <rect {...rect} fill="black" />
        </mask>
      </defs>
      <rect width="1000" height="1000" mask={`url(#${maskId})`} fill="rgba(15, 23, 42, 0.12)" />
      <rect {...rect} fill="none" stroke="#2563eb" strokeWidth={1.5 / scale} vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function imageVersion(img: SubmissionImage) {
  return img.image_rev ?? img.ocr_generation ?? 1
}

function fetchImage(img: SubmissionImage, variant: 'thumb' | 'proc' | 'orig', signal?: AbortSignal) {
  return fetchAuthenticatedBlobUrl(`${filesApi.imageUrl(img.id, variant)}&v=${imageVersion(img)}`, signal)
}

function imageCacheSignature(img: SubmissionImage): string {
  return `${img.id}:${imageVersion(img)}:${img.ocr_status}:${img.preprocess_meta?.applied_extra_rotate_cw ?? 0}:${img.prompt_version ?? ''}`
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
  type ImageMap = Record<number, { url: string; sig: string }>
  const [thumbMap, setThumbMap] = useState<ImageMap>({})
  const [loadingThumbIds, setLoadingThumbIds] = useState<Record<number, boolean>>({})
  const [thumbErrorMap, setThumbErrorMap] = useState<Record<number, boolean>>({})
  const [procMap, setProcMap] = useState<ImageMap>({})
  const [procErrorMap, setProcErrorMap] = useState<Record<number, boolean>>({})
  const [retryToken, setRetryToken] = useState<Record<number, number>>({})
  const thumbCacheRef = useRef<Map<number, { url: string; sig: string }>>(new Map())
  const procCacheRef = useRef(new LruBlobCache<ImageMap[number]>(8))
  const evictProc = useCallback((entry: ImageMap[number], id: number) => {
    URL.revokeObjectURL(entry.url)
    setProcMap((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])
  const stripRef = useRef<HTMLDivElement>(null)
  const thumbRequests = useRef(new Map<number, { sig: string; ctrl: AbortController }>())
  const [visibleThumbs, setVisibleThumbs] = useState(new Set<number>())
  useEffect(() => {
    const root = stripRef.current
    if (!root || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      setVisibleThumbs((prev) => {
        const next = new Set(prev)
        for (const entry of entries) {
          const id = Number(entry.target.getAttribute('data-thumb-id'))
          if (entry.isIntersecting) next.add(id)
          else next.delete(id)
        }
        return next
      })
    }, { root, rootMargin: '120px' })
    root.querySelectorAll('[data-thumb-id]').forEach((item) => observer.observe(item))
    return () => observer.disconnect()
  }, [images])

  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null
  const activeId = activeImage?.id ?? null

  const activeIdRef = useRef(activeId)
  useLayoutEffect(() => { activeIdRef.current = activeId }, [activeId])
  const cacheProc = useCallback((id: number, entry: ImageMap[number]) => {
    // Keep the main preview resident while strip requests finish out of order.
    if (activeIdRef.current !== null) procCacheRef.current.get(activeIdRef.current)
    procCacheRef.current.set(id, entry, evictProc)
    setProcMap((prev) => ({ ...prev, [id]: entry }))
  }, [evictProc])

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
    procCacheRef.current.pruneNotIn(activeIds, evictProc)

    const pending = thumbRequests.current
    for (const [id, request] of pending) {
      if (!activeIds.has(id)) {
        request.ctrl.abort()
        pending.delete(id)
        setLoadingThumbIds((prev) => ({ ...prev, [id]: false }))
      }
    }
    images.forEach((img) => {
      if (img.local_preview_url) return
      if (img.id < 0) return // optimistic placeholder
      if (typeof IntersectionObserver !== 'undefined' && img.id !== activeId && !visibleThumbs.has(img.id)) return

      const sig = `${imageCacheSignature(img)}#${retryToken[img.id] ?? 0}`
      const request = pending.get(img.id)
      if (request?.sig === sig || thumbCacheRef.current.get(img.id)?.sig === sig) return
      request?.ctrl.abort()
      const ctrl = new AbortController()
      pending.set(img.id, { sig, ctrl })
      setThumbErrorMap((prev) => ({ ...prev, [img.id]: false }))
      let fallback = false
      setLoadingThumbIds((prev) => ({ ...prev, [img.id]: true }))
      fetchImage(img, 'thumb', ctrl.signal)
        .catch((err) => {
          if (ctrl.signal.aborted || isAbortError(err)) throw err
          if (procCacheRef.current.get(img.id)?.sig === sig) return
          fallback = true
          return fetchImage(img, 'proc', ctrl.signal)
        })
        .then((blobUrl) => {
          if (blobUrl === undefined) return
          if (ctrl.signal.aborted) {
            URL.revokeObjectURL(blobUrl)
            return
          }
          if (fallback) {
            cacheProc(img.id, { url: blobUrl, sig })
            return
          }
          const prevEntry = thumbCacheRef.current.get(img.id)
          if (prevEntry && prevEntry.url !== blobUrl) {
            URL.revokeObjectURL(prevEntry.url)
          }
          const entry = { url: blobUrl, sig }
          thumbCacheRef.current.set(img.id, entry)
          setThumbMap((prev) => ({ ...prev, [img.id]: entry }))
        })
        .catch((err) => {
          if (ctrl.signal.aborted || isAbortError(err)) return
          setThumbErrorMap((prev) => ({ ...prev, [img.id]: true }))
        })
        .finally(() => {
          if (pending.get(img.id)?.ctrl !== ctrl) return
          pending.delete(img.id)
          setLoadingThumbIds((prev) => ({ ...prev, [img.id]: false }))
        })
    })
  }, [images, retryToken, visibleThumbs, activeId, evictProc, cacheProc])

  // Main preview: load 'proc' for active image (cached across switches)
  useEffect(() => {
    if (!activeImage || activeImage.local_preview_url || activeImage.id < 0) return

    const sig = `${imageCacheSignature(activeImage)}#${retryToken[activeImage.id] ?? 0}`
    const cached = procCacheRef.current.get(activeImage.id)
    if (cached && cached.sig === sig) return

    const ctrl = new AbortController()
    setProcErrorMap((prev) => ({ ...prev, [activeImage.id]: false }))
    fetchImage(activeImage, 'proc', ctrl.signal)
      .then((blobUrl) => {
        if (ctrl.signal.aborted) {
          URL.revokeObjectURL(blobUrl)
          return
        }
        cacheProc(activeImage.id, { url: blobUrl, sig })
      })
      .catch((err) => {
        if (isAbortError(err)) return
        setProcErrorMap((prev) => ({ ...prev, [activeImage.id]: true }))
      })

    return () => {
      ctrl.abort()
    }
  }, [activeImage, activeId, retryToken, cacheProc])

  useEffect(() => {
    const thumbCache = thumbCacheRef.current
    const procCache = procCacheRef.current
    const pending = thumbRequests.current
    return () => {
      for (const { ctrl } of pending.values()) ctrl.abort()
      pending.clear()
      setLoadingThumbIds({})
      for (const entry of thumbCache.values()) {
        URL.revokeObjectURL(entry.url)
      }
      thumbCache.clear()
      procCache.clear((entry) => URL.revokeObjectURL(entry.url))
    }
  }, [])

  const retry = useCallback((imageId: number) => {
    const existingThumb = thumbCacheRef.current.get(imageId)
    if (existingThumb) {
      URL.revokeObjectURL(existingThumb.url)
      thumbCacheRef.current.delete(imageId)
    }
    procCacheRef.current.delete(imageId, evictProc)
    setThumbMap((prev) => {
      const next = { ...prev }
      delete next[imageId]
      return next
    })

    setThumbErrorMap((prev) => ({ ...prev, [imageId]: false }))
    setProcErrorMap((prev) => ({ ...prev, [imageId]: false }))
    setRetryToken((prev) => ({ ...prev, [imageId]: (prev[imageId] || 0) + 1 }))
  }, [evictProc])

  const currentUrl = (img: SubmissionImage, variant: 'thumb' | 'proc') => {
    const sig = `${imageCacheSignature(img)}#${retryToken[img.id] ?? 0}`
    const thumb = thumbMap[img.id]
    const entry = variant === 'thumb' && thumb?.sig === sig ? thumb : procMap[img.id]
    return entry?.sig === sig ? entry.url : undefined
  }
  return { stripRef, currentUrl, loadingThumbIds, thumbErrorMap, procErrorMap, retry }
}

export const ImageViewer = forwardRef<ImageViewerHandle, ImageViewerProps>(function ImageViewer({
  activeRowAnchor,
  activeRecordId,
  activeCellColIndex,
  spotlightAutoZoomSeq = 0,
  onSelectRecordByImageClick,
  onAppendFiles,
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
  onReprocessWithRotate,
  reprocessingImageId = null,
}, ref) {
  const { showToast } = useToast()
  const { stripRef, currentUrl, loadingThumbIds, thumbErrorMap, procErrorMap, retry } = useAuthenticatedImages(
    images,
    activeImageId,
  )
  const fileInputRef = useRef<HTMLInputElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const [canvas, setCanvas] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setCanvas({ width, height })
    })
    observer.observe(canvasRef.current!)
    return () => observer.disconnect()
  }, [])

  const lastFlashSeq = useRef(flashSeq)
  const [flashing, setFlashing] = useState(false)
  useEffect(() => {
    if (lastFlashSeq.current === flashSeq) return
    lastFlashSeq.current = flashSeq
    setFlashing(true)
    const timer = window.setTimeout(() => setFlashing(false), 600)
    return () => window.clearTimeout(timer)
  }, [flashSeq])

  const activeThumbRef = useRef<HTMLButtonElement>(null)
  const [locked, setLocked] = useState(false)
  const [original, setOriginal] = useState(false)
  const [peeking, setPeeking] = useState(false)
  const [guide, setGuide] = useState(false)
  const [guideY, setGuideY] = useState(0.5)
  const [dropping, setDropping] = useState(false)
  const [natural, setNatural] = useState({ src: '', width: 0, height: 0 })
  const [scale, setScale] = useState(1)
  const [fitMode, setFitMode] = useState(true)
  const [rotation, setRotation] = useState(0)
  const sideways = rotation % 180 !== 0
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const panStartRef = useRef({ x: 0, y: 0, ox: 0, oy: 0, dragged: false })
  const transformRef = useRef({ scale: 1, offset: { x: 0, y: 0 } })
  transformRef.current = { scale, offset }

  const [deleteTarget, setDeleteTarget] = useState<SubmissionImage | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [downloadingOrig, setDownloadingOrig] = useState(false)

  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null
  const activeIndex = activeImage ? images.indexOf(activeImage) : -1
  const [brokenProc, setBrokenProc] = useState<string>()
  const preview = activeImage?.local_preview_url || (activeImage && currentUrl(activeImage, 'proc'))
  const procSrc = preview === brokenProc ? null : preview
  const fallback = activeImage && !procSrc && (procErrorMap[activeImage.id] || !!preview)
  const showOrig = !!(original || peeking || fallback) && !!activeImage && activeImage.id > 0 && !activeImage.local_preview_url
  const normalizedRotation = ((rotation % 360) + 360) % 360
  const maskId = useId()
  const evidence = !showOrig && activeImage && activeRecordId != null
    ? records.find((row) => row.id === activeRecordId && row.image_id === activeImage.id &&
        isEvidenceCurrentForImage(row.ocr_evidence, imageVersion(activeImage)))?.ocr_evidence
    : null
  const cell = activeCellColIndex == null ? null : evidence?.cell_bboxes?.[String(activeCellColIndex)]
  const box = isValidBboxNorm(cell) ? cell : evidence?.bbox_norm
  const activeSpotlightBox = isValidBboxNorm(box) ? box : null
  const autoRotation = activeImage?.ocr_evidence?.auto_rotated_cw
  const confidence = activeImage?.ocr_evidence?.document_confidence
  const rev = activeImage && imageVersion(activeImage)
  const [orig, setOrig] = useState<{ id: number; rev: number; url?: string } | null>(null)
  // Keep only the current sheet's loaded original for repeated peeks.
  const cachedOrig = orig?.url && orig.id === activeImage?.id && orig.rev === rev
  const origId = activeImage && (showOrig || cachedOrig) ? activeImage.id : null
  const [origRetry, setOrigRetry] = useState(0)
  useEffect(() => {
    if (origId == null || rev == null) return
    const ctrl = new AbortController()
    let url: string | undefined
    setOrig(null)
    fetchAuthenticatedBlobUrl(`${filesApi.imageUrl(origId, 'orig')}&v=${rev}`, ctrl.signal)
      .then((blob) => {
        if (ctrl.signal.aborted) return URL.revokeObjectURL(blob)
        url = blob
        setOrig({ id: origId, rev, url })
      })
      .catch((err) => {
        if (!ctrl.signal.aborted && !isAbortError(err)) setOrig({ id: origId, rev })
      })
    return () => {
      ctrl.abort()
      if (url) URL.revokeObjectURL(url)
      setOrig(null)
    }
  }, [origId, rev, origRetry])

  const currentOrig = showOrig && orig && orig.id === origId && orig.rev === rev ? orig : null
  const activeSrc = currentOrig?.url || procSrc
  const activeError = showOrig ? currentOrig && !currentOrig.url : activeImage && !procSrc && procErrorMap[activeImage.id]
  const person = [activeRowAnchor?.staffCode, activeRowAnchor?.staffName].filter(Boolean).join(' ') || activeRowAnchor?.rowLabel
  const anchor = [person, activeRowAnchor?.quantity].filter((v) => v != null && v !== '').join(' · ')
  const append = onAppendFiles ?? onAddFiles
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

  const lastImage = useRef({ id: activeImage?.id, submission_id: activeImage?.submission_id, image_rev: activeImage?.image_rev, rev })
  useLayoutEffect(() => {
    const previous = lastImage.current
    lastImage.current = { id: activeImage?.id, submission_id: activeImage?.submission_id, image_rev: activeImage?.image_rev, rev }
    if (previous.id === activeImage?.id && previous.submission_id === activeImage?.submission_id) {
      if (previous.image_rev !== activeImage?.image_rev || previous.rev !== rev) setRotation(0)
      return
    }
    setPanning(false)
    if (!locked || previous?.submission_id !== activeImage?.submission_id) resetTransform()
  }, [activeImage?.id, activeImage?.submission_id, activeImage?.image_rev, rev, locked, resetTransform])

  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  }, [activeImage?.id, activeIndex])

  // Keep at least half of each visible dimension (25% of the available area).
  const width = sideways ? natural.height : natural.width
  const height = sideways ? natural.width : natural.height
  const fit = width && height ? Math.min(canvas.width / width, canvas.height / height) : 1
  const factor = scale * (fitMode ? fit : 1)
  const lastZoomSeq = useRef(0)
  useLayoutEffect(() => {
    if (lastZoomSeq.current === spotlightAutoZoomSeq) return
    if (spotlightAutoZoomSeq <= 0 || locked || showOrig || !activeSpotlightBox) {
      lastZoomSeq.current = spotlightAutoZoomSeq
      return
    }
    if (!activeSrc || natural.src !== activeSrc || !fit) return
    lastZoomSeq.current = spotlightAutoZoomSeq
    const { scale, tx, ty } = computeSpotlightViewport(activeSpotlightBox,
      sideways ? canvas.height : canvas.width, sideways ? canvas.width : canvas.height,
      natural.width * fit, natural.height * fit)
    setFitMode(true)
    setScale(scale)
    setOffset(normalizedRotation === 90 ? { x: -ty, y: tx }
      : normalizedRotation === 180 ? { x: -tx, y: -ty }
      : normalizedRotation === 270 ? { x: ty, y: -tx } : { x: tx, y: ty })
  }, [spotlightAutoZoomSeq, locked, showOrig, activeSpotlightBox, activeSrc, natural, fit, sideways, canvas, normalizedRotation])
  const maxX = Math.max(canvas.width, width * factor) / 2
  const maxY = Math.max(canvas.height, height * factor) / 2
  useLayoutEffect(() => {
    if (!activeSrc || natural.src !== activeSrc || !canvas.width || !canvas.height) return
    const x = Math.max(-maxX, Math.min(maxX, offset.x))
    const y = Math.max(-maxY, Math.min(maxY, offset.y))
    if (x !== offset.x || y !== offset.y) setOffset({ x, y })
  }, [activeSrc, natural.src, canvas, maxX, maxY, offset])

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

  const rotateCw = () => setRotation((r) => (r + 90) % 360)
  const toggleViewportLock = () => setLocked((v) => !v)
  const toggleReadingGuide = () => setGuide((v) => !v)
  const setPeekOrig = (peek: boolean) => {
    if (peek) setOriginal(false)
    setPeeking(peek)
  }
  const moveImage = useCallback((delta: number) => {
    const next = images[activeIndex + delta]
    if (next) onSelectImage(next.id)
  }, [activeIndex, images, onSelectImage])
  useImperativeHandle(ref, () => ({
    zoomIn: () => zoomBy(0.2),
    zoomOut: () => zoomBy(-0.2),
    rotateCw, setPeekOrig, toggleViewportLock, toggleReadingGuide,
    prevImage: () => moveImage(-1),
    nextImage: () => moveImage(1),
  }))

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
        rotateCw()
      } else if (['l', 'g', 'o'].includes(e.key.toLowerCase())) {
        e.preventDefault()
        if (e.repeat) return
        if (e.key.toLowerCase() === 'l') toggleViewportLock()
        else if (e.key.toLowerCase() === 'g') toggleReadingGuide()
        else setPeekOrig(true)
      } else if (e.key === '0') {
        e.preventDefault()
        resetTransform()
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (images.length <= 1) return
        e.preventDefault()
        moveImage(e.key === 'ArrowLeft' ? -1 : 1)
      }
    }

    const release = () => setPeeking(false)
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'KeyO' || e.key.toLowerCase() === 'o') release()
    }
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp, true)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp, true)
      window.removeEventListener('blur', release)
    }
  }, [images.length, moveImage, zoomBy, resetTransform])

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || !activeSrc || activeError) return
    e.preventDefault()
    setPanning(true)
    panStartRef.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y, dragged: false }
  }

  useEffect(() => {
    if (!panning) return
    const handleMove = (e: PointerEvent) => {
      const start = panStartRef.current
      if (!start.dragged && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 5) return
      start.dragged = true
      setOffset({
        x: panStartRef.current.ox + (e.clientX - panStartRef.current.x),
        y: panStartRef.current.oy + (e.clientY - panStartRef.current.y),
      })
    }
    const handleUp = () => setPanning(false)
    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
    window.addEventListener('pointercancel', handleUp)
    window.addEventListener('blur', handleUp)
    return () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      window.removeEventListener('pointercancel', handleUp)
      window.removeEventListener('blur', handleUp)
    }
  }, [panning])

  const handleImageClick = (e: React.MouseEvent<HTMLImageElement>) => {
    const start = panStartRef.current
    if (showOrig || !activeImage || !onSelectRecordByImageClick || start.dragged ||
        Math.hypot(e.clientX - start.x, e.clientY - start.y) >= 5) return
    const rect = e.currentTarget.getBoundingClientRect()
    const point = clientPointToNorm1000(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height, normalizedRotation)
    if (!point) return
    const candidates: Array<{ id: number; bbox: BboxNorm; isCell?: boolean }> = []
    for (const row of records) {
      if (row.image_id !== activeImage.id || !isEvidenceCurrentForImage(row.ocr_evidence, imageVersion(activeImage))) continue
      const bbox = row.ocr_evidence?.bbox_norm
      if (isValidBboxNorm(bbox)) candidates.push({ id: row.id, bbox })
      for (const cell of Object.values(row.ocr_evidence?.cell_bboxes ?? {})) {
        if (isValidBboxNorm(cell)) candidates.push({ id: row.id, bbox: cell, isCell: true })
      }
    }
    const hit = hitTestRecordBbox(...point, candidates)
    if (hit != null) onSelectRecordByImageClick(hit)
  }

  const handleDownloadOriginal = async () => {
    if (!activeImage || activeImage.id < 0 || downloadingOrig) return
    setDownloadingOrig(true)
    try {
      const blobUrl = await fetchImage(activeImage, 'orig')
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = activeImage.original_filename || `sheet_${activeImage.id}`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
    } catch (err) {
      console.error('Failed to download original image', err)
      showToast('下载原图失败，请检查网络或登录状态后重试', 'error')
    } finally {
      setDownloadingOrig(false)
    }
  }

  const verified = new Map<number, boolean>()
  for (const row of records) {
    if (row.image_id != null) verified.set(row.image_id, row.is_verified && verified.get(row.image_id) !== false)
  }
  const getThumbStatusDot = (img: SubmissionImage) => {
    const busy =
      img.ocr_status === 'pending' || img.ocr_status === 'processing' || reprocessingImageId === img.id
    if (busy) {
      return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-blue-500" aria-label="识别中" />
    }
    if (img.ocr_status === 'failed') {
      return <X className="size-3.5 shrink-0 text-rose-600" strokeWidth={3} aria-label="识别失败" />
    }
    if (img.triage_status === 'red') {
      return <span className="size-2.5 shrink-0 rounded-full bg-rose-500" title="有阻断错误" />
    }
    if (img.triage_status === 'yellow') {
      return <span className="size-2.5 shrink-0 rounded-full bg-amber-400" title="有警告" />
    }
    if (verified.get(img.id)) {
      return <Check className="size-3.5 shrink-0 text-emerald-600" strokeWidth={3} aria-label="全部核对完成" />
    }
    return <span className="size-2.5 shrink-0 rounded-full border border-slate-400" title="待核对" />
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
      <div className="flex shrink-0 items-center border-b border-slate-300/80 bg-white">
        <span className="shrink-0 pl-3 text-xs font-medium text-slate-600 tabular-nums">{activeIndex + 1} / {images.length}</span>
        <div ref={stripRef} className="flex items-center gap-2 overflow-x-auto px-3 py-2">
        {images.map((img, idx) => {
          const isActive = activeImage?.id === img.id
          const src = img.local_preview_url || currentUrl(img, 'thumb') || currentUrl(img, 'proc')
          const sheetNo = img.sheet_no?.trim()
          const label = sheetNo || `图 ${idx + 1}`
          const busy =
            img.ocr_status === 'pending' || img.ocr_status === 'processing' || reprocessingImageId === img.id
          return (
            <div key={img.id} data-thumb-id={img.id} className="group relative shrink-0">
              <button
                type="button"
                ref={isActive ? activeThumbRef : null}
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
                      ) : loadingThumbIds[img.id] ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <span className="text-[10px]">#{idx + 1}</span>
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
      </div>

      {/* Main canvas */}
      <div
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={(e) => {
          if (!guide || panning) return
          const rect = e.currentTarget.getBoundingClientRect()
          setGuideY(Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)))
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          if (editable && !disabled) setDropping(true)
          else e.dataTransfer.dropEffect = 'none'
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
        }}
        onDrop={(e) => {
          setDropping(false)
          if (!e.dataTransfer.files.length) return
          e.preventDefault()
          if (editable && !disabled && !append) return // Existing workbench handles bubbled drops.
          e.stopPropagation()
          if (!editable || disabled || !append) return
          append(Array.from(e.dataTransfer.files))
        }}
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
            <p className="text-sm font-medium">{showOrig ? '高清原图' : '识别图'}加载失败</p>
            <Button size="xs" variant="outline" onClick={() => showOrig ? setOrigRetry((n) => n + 1) : retry(activeImage.id)}>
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
            className="relative flex shrink-0 items-center justify-center"
          >
            <img
              src={activeSrc}
              onClick={handleImageClick}
              onError={() => {
                if (currentOrig?.url) setOrig({ id: currentOrig.id, rev: currentOrig.rev })
                else if (!activeImage.local_preview_url) setBrokenProc(activeSrc)
              }}
              onLoad={({ currentTarget: img }) => setNatural({ src: activeSrc, width: img.naturalWidth, height: img.naturalHeight })}
              alt={activeImage.sheet_no || activeImage.original_filename}
              draggable={false}
              className="max-w-none object-contain"
              style={fitMode ? {
                width: natural.width * fit,
                height: natural.height * fit,
              } : undefined}
            />
            {activeSpotlightBox && natural.src === activeSrc && (
              <Spotlight box={activeSpotlightBox} maskId={maskId} scale={scale} />
            )}
          </div>
        )}

        {guide && activeSrc && !activeError && (
          <div className="pointer-events-none absolute inset-x-0 h-px bg-blue-400/65" style={{ top: `${guideY * 100}%` }}>
            <div
              className="pointer-events-auto absolute -top-2 left-0 h-4 w-3 touch-none cursor-ns-resize rounded-r bg-blue-500/70"
              title="上下拖动阅读标尺"
              onPointerDown={(e) => {
                e.stopPropagation()
                e.currentTarget.setPointerCapture(e.pointerId)
              }}
            />
          </div>
        )}
        {showOrig && !currentOrig && procSrc && (
          <span className="pointer-events-none absolute top-3 right-3 rounded bg-white/90 px-2 py-1 text-xs">原图加载中…</span>
        )}
        {dropping && editable && !disabled && (
          <div className="pointer-events-none absolute inset-3 z-10 grid place-items-center rounded-lg border-2 border-dashed border-blue-500 bg-blue-50/80 text-sm font-medium text-blue-700">
            松开追加图片
          </div>
        )}
        {anchor && activeImage && (
          <span className="pointer-events-none absolute top-2.5 left-3 max-w-[72%] truncate rounded bg-white/85 px-2 py-0.5 text-xs text-slate-700 tabular-nums">
            {anchor}
          </span>
        )}
        {/* Active filename pill top-left */}
        {activeImage && (
          <div style={{ top: anchor ? 34 : 10 }} className="pointer-events-none absolute left-3 flex max-w-[72%] items-center gap-1.5 rounded-md bg-slate-900/60 px-2 py-0.5 text-[11px] text-white backdrop-blur-xs">
            {activeImage.sheet_no && (
              <span className="pointer-events-auto truncate font-semibold font-mono tabular-nums" title={`No.${activeImage.sheet_no}`}>
                No.{activeImage.sheet_no}
              </span>
            )}
            <span className="truncate opacity-85">{activeImage.original_filename}</span>
          </div>
        )}

        {activeImage && activeSrc && !activeError && (
          <div style={{ top: anchor ? 60 : 36 }} className="pointer-events-none absolute inset-x-3 flex flex-col items-start gap-1 text-[11px] text-slate-700">
            {editable && normalizedRotation !== 0 && (
              <div onPointerDown={e => e.stopPropagation()} className="pointer-events-auto flex flex-wrap items-center gap-x-2 rounded-lg bg-white/95 px-2 py-1 shadow-sm">
                当前画面已旋转 {normalizedRotation}°（仅预览）
                <button type="button" className="cursor-pointer text-blue-700 disabled:text-slate-400"
                  disabled={!onReprocessWithRotate || disabled || isActiveProcessing || activeImage.id <= 0}
                  onClick={() => onReprocessWithRotate?.(normalizedRotation)}>按此方向重新识别</button>
                <button type="button" className="cursor-pointer" onClick={() => setRotation(0)}>重置</button>
              </div>
            )}
            {confidence != null && confidence < 0.75 && !showOrig && (
              <span className="rounded bg-white/90 px-2 py-1">整张图片偏模糊，建议按 O 切换高清原图对照</span>
            )}
            {!!autoRotation && <span className="rounded bg-white/85 px-2 py-0.5">已自动顺时针摆正 {autoRotation}°</span>}
          </div>
        )}

        {/* Floating bottom-center toolbar */}
        {activeImage && (activeSrc || showOrig || activeError) && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onPointerMove={(e) => e.stopPropagation()}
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
              onClick={rotateCw}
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

            <button
              type="button"
              aria-pressed={locked}
              title="锁视口 (L)"
              onClick={toggleViewportLock}
              className="flex cursor-pointer items-center gap-1 rounded-md p-1.5 text-xs hover:bg-slate-100 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
            >
              <Lock className="size-3.5" /><span className="hidden @[560px]:inline">锁视口</span>
            </button>
            <button
              type="button"
              aria-pressed={guide}
              title="阅读标尺 (G)"
              onClick={toggleReadingGuide}
              className="cursor-pointer rounded-md p-1.5 hover:bg-slate-100 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
            >
              <Ruler className="size-3.5" />
            </button>
            {activeImage.id > 0 && (
              <div className="flex rounded-md bg-slate-100 p-0.5 text-xs">
                {['识别图', '高清原图'].map((label, index) => (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={showOrig === (index === 1)}
                    title={index ? '高清原图（按住 O 瞬看）' : label}
                    onClick={() => {
                      if (!index && fallback) retry(activeImage.id)
                      setPeeking(false)
                      setOriginal(index === 1)
                    }}
                    className="cursor-pointer rounded px-1 py-0.5 aria-pressed:bg-white aria-pressed:text-blue-700 aria-pressed:shadow-sm"
                  >{label}</button>
                ))}
              </div>
            )}
            {activeImage.id > 0 && (
              <>
                <div className="mx-0.5 h-3.5 w-px bg-slate-200 @[460px]:mx-1" />
                {editable && onReprocessImage && (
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
        intent="danger"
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
})
