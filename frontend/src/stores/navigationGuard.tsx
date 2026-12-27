import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useBlocker } from 'react-router-dom'
import { Button } from '../components/ui/Button'
import { Modal } from '../components/ui/Modal'

interface Guard {
  isDirty: () => boolean
  flushSave: () => Promise<boolean>
}
type Action = () => void | Promise<void>
interface GuardContext {
  saving: boolean
  isDirty: () => boolean
  register: (guard: Guard) => () => void
  requestNavigation: (action: Action) => Promise<void>
  confirmSessionExit: (exit: Action) => void
}
const NavigationGuardContext = createContext<GuardContext | null>(null)

export function useNavigationGuard() {
  const value = useContext(NavigationGuardContext)
  if (!value) throw new Error('NavigationGuardProvider is missing')
  return value
}

export function useRegisterNavigationGuard(guard: Guard) {
  const { register } = useNavigationGuard()
  useLayoutEffect(() => register(guard), [register, guard])
}

export function NavigationGuardProvider({ children }: { children: ReactNode }) {
  const current = useRef<Guard | null>(null)
  const busy = useRef(false)
  const proceeding = useRef(false)
  const [saving, setSaving] = useState(false)
  const [choose, setChoose] = useState<((choice: 'retry' | 'stay' | 'discard') => void) | null>(null)
  const register = useCallback((guard: Guard) => {
    current.current = guard
    return () => { if (current.current === guard) current.current = null }
  }, [])
  const isDirty = useCallback(() => current.current?.isDirty() ?? false, [])
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!isDirty()) return
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [isDirty])

  // A save can itself be waiting for reauthentication. Never wait on it to exit the dialog.
  const confirmSessionExit = (exit: Action) => {
    if (!window.confirm('确定退出到登录页？未保存的编辑将丢失。')) return
    current.current = null
    choose?.('stay')
    void exit()
  }

  const requestNavigation = useCallback(async (action: Action) => {
    if (busy.current) return
    busy.current = true
    try {
      while (current.current?.isDirty()) {
        setSaving(true)
        let saved = false
        try {
          saved = await current.current.flushSave()
        } catch {
          // A rejected save needs the same explicit decision as a false result.
        } finally {
          setSaving(false)
        }
        if (!current.current) return
        if (saved) break
        const choice = await new Promise<'retry' | 'stay' | 'discard'>(resolve => setChoose(() => resolve))
        setChoose(null)
        if (choice === 'stay') return
        if (choice === 'discard') break
      }
      proceeding.current = true
      await action()
    } finally {
      proceeding.current = false
      busy.current = false
    }
  }, [])

  const blocker = useBlocker(useCallback(() => !proceeding.current && isDirty(), [isDirty]))
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    let proceeded = false
    void requestNavigation(() => {
      proceeded = true
      blocker.proceed()
    }).finally(() => { if (!proceeded) blocker.reset() })
  }, [blocker, requestNavigation])

  return (
    <NavigationGuardContext.Provider value={{ register, isDirty, requestNavigation, confirmSessionExit, saving }}>
      {children}
      <Modal open={!!choose} title="修改尚未保存，是否离开？" onClose={() => choose?.('stay')}
        footer={<>
          <Button size="sm" onClick={() => choose?.('retry')}>重试保存</Button>
          <Button size="sm" data-autofocus variant="outline" onClick={() => choose?.('stay')}>留下继续编辑</Button>
          <Button size="sm" variant="danger-outline" onClick={() => choose?.('discard')}>放弃修改离开</Button>
        </>}>
        放弃后，本次未保存的修改将丢失。
      </Modal>
    </NavigationGuardContext.Provider>
  )
}
