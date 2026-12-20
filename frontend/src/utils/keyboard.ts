export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return Boolean(target.closest('[contenteditable="true"], [contenteditable=""]'))
}

export function isDialogOpen(): boolean {
  return !!document.querySelector('[role="dialog"]')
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
