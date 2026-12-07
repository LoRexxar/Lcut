import { useEffect, useEffectEvent } from 'react'

export function useSpacePlayback(enabled: boolean, toggle: () => void) {
  const togglePlayback = useEffectEvent(toggle)
  useEffect(() => {
    if (!enabled) return
    let handled = false
    function keydown(event: KeyboardEvent) {
      if (event.code !== 'Space' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const focused = document.activeElement as HTMLElement | null
      if (document.querySelector('dialog[open]') || focused?.isContentEditable ||
          focused?.closest('textarea, select, [role="menu"], [role="combobox"], [role="textbox"]') ||
          (focused instanceof HTMLInputElement && focused.type !== 'range')) return
      if (event.repeat && !handled) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) {
        handled = true
        togglePlayback()
      }
    }
    function keyup(event: KeyboardEvent) {
      if (event.code !== 'Space' || !handled) return
      handled = false
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('keyup', keyup, true)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('keyup', keyup, true)
    }
  }, [enabled])
}
