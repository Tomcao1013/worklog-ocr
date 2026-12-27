import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { authApi } from '../api/endpoints'
import type { UserGuideOut } from '../api/types'
import { useToast } from '../components/ui/Toast'
import { useAuth } from './auth'

export const REPLAY_GUIDE_EVENT = 'worklog:replay-guide'
export function triggerReplayGuide() {
  window.dispatchEvent(new Event(REPLAY_GUIDE_EVENT))
}

type Mode = 'hidden' | 'full' | 'collapsed' | 'device_notice'

function readFlag(key: string) {
  try { return localStorage.getItem(key) === '1' } catch { return null }
}

function remember(key: string) {
  try { localStorage.setItem(key, '1') } catch { /* 本次会话仍由内存去重。 */ }
}

function useGuideSession(identity: string) {
  const { showToast } = useToast()
  const seenKey = `worklog:guide:v1:${identity}:seen`
  const hintKey = (scene: string) => `worklog:hint:v1:${identity}:${scene}`
  const [seen, setSeen] = useState(() => readFlag(seenKey))
  const [hints, setHints] = useState(() => new Set<string>())
  const [progress, setProgress] = useState<UserGuideOut | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [replaying, setReplaying] = useState(false)
  const sequence = useRef(0)
  const active = useRef(false)
  const skipping = useRef<Promise<UserGuideOut> | null>(null)

  const refreshGuide = useCallback(async () => {
    if (!active.current) return
    const request = ++sequence.current
    setLoading(true)
    setLoadFailed(false)
    try {
      // 跳过和业务刷新并发时，等写入结束再读最新进度。
      if (skipping.current) await skipping.current.catch(() => undefined)
      if (request !== sequence.current) return
      const data = await authApi.getGuide()
      if (request === sequence.current) setProgress(data)
    } catch {
      if (request === sequence.current) setLoadFailed(true)
    } finally {
      if (request === sequence.current) setLoading(false)
    }
  }, [])

  useLayoutEffect(() => {
    active.current = true
    void refreshGuide()
    return () => { active.current = false; sequence.current++ }
  }, [refreshGuide])

  const startReplay = useCallback(() => setReplaying(true), [])
  useEffect(() => {
    window.addEventListener(REPLAY_GUIDE_EVENT, startReplay)
    return () => window.removeEventListener(REPLAY_GUIDE_EVENT, startReplay)
  }, [startReplay])

  const step = progress?.step ?? null
  const skipped = progress?.skipped ?? false
  const ready = !loading && !loadFailed && step !== null
  const first = step === 'new' && !seen
  let mode: Mode = 'hidden'
  if (ready) {
    if (replaying) mode = 'full'
    else if (!skipped && step !== 'completed' && !dismissed) {
      if (expanded || first) mode = 'full'
      else if (seen) mode = 'collapsed'
      else if (seen === false) mode = 'device_notice'
    }
  }

  useEffect(() => {
    if (!ready || !first || skipped || replaying || expanded) return
    setExpanded(true)
    setSeen(true)
    remember(seenKey)
    const request = ++sequence.current
    void authApi.postGuideEvent('start').then(data => {
      if (request === sequence.current) setProgress(data)
    }).catch(() => { /* 保留已读取的进度，教学上报不阻塞业务。 */ })
  }, [ready, first, skipped, replaying, expanded, seenKey])

  async function skipGuide() {
    if (replaying || skipping.current || !active.current) return
    const request = ++sequence.current
    try {
      skipping.current = authApi.postGuideEvent('skip')
      const data = await skipping.current
      if (request === sequence.current) setProgress(data)
    } catch {
      if (active.current) showToast('跳过引导失败，请重试', 'warning')
    } finally {
      skipping.current = null
    }
  }

  function expandGuide() {
    remember(seenKey)
    setSeen(true)
    setDismissed(false)
    setExpanded(true)
  }

  function dismissDeviceNotice() {
    remember(seenKey)
    setSeen(true)
    setDismissed(true)
  }

  function markHintSeen(scene: string) {
    remember(hintKey(scene))
    setHints(previous => new Set(previous).add(scene))
  }

  return {
    step, skipped, loading, loadFailed, mode, replaying, refreshGuide, skipGuide, expandGuide,
    dismissDeviceNotice, startReplay, stopReplay: () => setReplaying(false), markHintSeen,
    hasSeenHint: (scene: string) => hints.has(scene) || readFlag(hintKey(scene)) === true,
  }
}

const GuideContext = createContext<ReturnType<typeof useGuideSession> | null>(null)

function GuideSession({ identity, children }: { identity: string; children: ReactNode }) {
  const guide = useGuideSession(identity)
  return <GuideContext.Provider value={guide}>{children}</GuideContext.Provider>
}

export function GuideProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  if (!user) return children
  const identity = `${user.id}:${user.role}`
  return <GuideSession key={identity} identity={identity}>{children}</GuideSession>
}

export function useGuide() {
  const guide = useContext(GuideContext)
  if (!guide) throw new Error('useGuide requires a signed-in GuideProvider')
  return guide
}

export function GuidePrompt() {
  const { mode, expandGuide, dismissDeviceNotice, skipGuide } = useGuide()
  const device = mode === 'device_notice'
  if (!device && mode !== 'collapsed') return null
  return <div className="flex flex-wrap items-center gap-3 text-sm text-slate-700">
    {device ? '快速熟悉工作台' : '继续上次引导'}
    <button type="button" className="min-h-8 text-wl-strong hover:underline" onClick={expandGuide}>{device ? '查看步骤' : '展开'}</button>
    <button type="button" className="min-h-8 hover:underline" onClick={device ? dismissDeviceNotice : skipGuide}>{device ? '知道了' : '跳过'}</button>
  </div>
}
