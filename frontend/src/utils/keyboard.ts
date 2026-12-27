import { createContext, createElement, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'

export interface ShortcutItem {
  id: string
  keys: string
  label: string
  group: string
  enabled?: boolean
}

function createRegistry() {
  const entries = new Set<ShortcutItem[]>()
  const listeners = new Set<() => void>()
  let snapshot: ShortcutItem[] = []
  function notify() {
    snapshot = [...new Map([...entries].flat().map((item) => [item.id, item])).values()]
    listeners.forEach((listener) => listener())
  }
  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    register(items: ShortcutItem[]) {
      entries.add(items)
      notify()
      return () => { entries.delete(items); notify() }
    },
  }
}

// Existing pages can share registrations before they opt into an isolated provider.
export const ShortcutContext = createContext(createRegistry())

export function ShortcutProvider({ children }: { children: ReactNode }) {
  const [registry] = useState(createRegistry)
  return createElement(ShortcutContext.Provider, { value: registry }, children)
}

export function useRegisterShortcuts(items: ShortcutItem[], deps?: unknown[]) {
  const registry = useContext(ShortcutContext)
  // Inline arrays are common; re-register only when the descriptor values change.
  useEffect(() => registry.register([...items]), [registry, ...(deps ?? [JSON.stringify(items)])])
}

export function useShortcuts(fallback: ShortcutItem[] = []) {
  const registry = useContext(ShortcutContext)
  const items = useSyncExternalStore(registry.subscribe, registry.snapshot, registry.snapshot)
  // SplitPane may be the only migrated component on a legacy workbench.
  const list = items.every((item) => item.group === 'split') ? [...fallback, ...items] : items
  return list.filter((item) => item.enabled !== false)
}

export function formatShortcutKeys(keys: string, mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform)) {
  return keys.replace(/Ctrl\/⌘|\b(?:Ctrl|Cmd|Mod)\b|⌘/gi, mac ? '⌘' : 'Ctrl')
    .replace(/\b(?:Alt|Option)\b|⌥/gi, mac ? '⌥' : 'Alt')
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return Boolean(target.closest('[contenteditable="true"], [contenteditable=""]'))
}

export function isDialogOpen(): boolean {
  return !!document.querySelector('[role="dialog"], dialog[open]')
}

export function bindIssueShortcuts(onNext: () => void, onPrev: () => void) {
  const handleKeyDown = (event: KeyboardEvent) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    if (event.defaultPrevented || event.isComposing || event.target instanceof HTMLSelectElement || isDialogOpen()) return
    event.preventDefault()
    if (event.key === 'ArrowDown') onNext()
    else onPrev()
  }
  window.addEventListener('keydown', handleKeyDown)
  return () => window.removeEventListener('keydown', handleKeyDown)
}
